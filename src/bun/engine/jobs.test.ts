/**
 * @file jobs.test.ts
 * @description Unit tests for `JobSupervisor` lane concurrency, `lockScope` gating, and `markCommitted` cancellation guards.
 * @architecture Tests `src/bun/engine/jobs.ts` with `PruneDatabase` and `EngineEventBus` in an isolated sandbox.
 * @agent_note Run via `bun run test`; verifies bidirectional `pkg-db` / `fwupd` lock-scope serialization across lanes.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "#shared/errors.ts";
import { PruneDatabase } from "./db";
import { EngineEventBus } from "./event-bus";
import { JobSupervisor } from "./jobs";

const createDeferred = () => {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
};

describe("JobSupervisor lockScope & markCommitted", () => {
	let sandboxDir: string;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-jobs-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
	});

	afterEach(() => {
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("gates mutation and same-scope probe/scan jobs bidirectionally across lanes", async () => {
		const events: string[] = [];
		let releaseProbe1!: () => void;
		const probe1Barrier = new Promise<void>((r) => {
			releaseProbe1 = r;
		});

		const probe1 = supervisor.submit({
			domain: "updates",
			kind: "updates_probe",
			lane: "probe",
			lockScope: "pkg-db",
			run: async () => {
				events.push("probe1:start");
				await probe1Barrier;
				events.push("probe1:end");
			},
		});

		// Second probe with same lockScope must wait even though probe concurrency is 2.
		const probe2 = supervisor.submit({
			domain: "cleaner",
			kind: "pkg_cache_probe",
			lane: "probe",
			lockScope: "pkg-db",
			run: async () => {
				events.push("probe2:start");
			},
		});

		// Unrelated probe (lockScope: 'none') must NOT be blocked in probe slot 2.
		const probeFree = supervisor.submit({
			domain: "telemetry",
			kind: "telemetry_sample",
			lane: "probe",
			lockScope: "none",
			run: async () => {
				events.push("probeFree:start");
			},
		});

		// Queued mutation with matching lockScope must wait for active probe1.
		const mutPkg = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			lockScope: "pkg-db",
			run: async () => {
				events.push("mutPkg:start");
			},
		});

		// Queued scan with matching lockScope must also wait for active probe1.
		const scanPkg = supervisor.submit({
			domain: "storage",
			kind: "pkg_scan",
			lane: "scan",
			lockScope: "pkg-db",
			run: async () => {
				events.push("scanPkg:start");
			},
		});

		await Bun.sleep(25);
		expect(db.getJob(probe1.jobId)?.status).toBe("running");
		expect(db.getJob(probe2.jobId)?.status).toBe("waiting-for-lock");
		expect(db.getJob(probeFree.jobId)?.status).toBe("succeeded");
		expect(db.getJob(mutPkg.jobId)?.status).toBe("waiting-for-lock");
		expect(db.getJob(scanPkg.jobId)?.status).toBe("waiting-for-lock");

		releaseProbe1();
		await Bun.sleep(40);

		expect(db.getJob(probe1.jobId)?.status).toBe("succeeded");
		expect(db.getJob(probe2.jobId)?.status).toBe("succeeded");
		expect(db.getJob(mutPkg.jobId)?.status).toBe("succeeded");
		expect(db.getJob(scanPkg.jobId)?.status).toBe("succeeded");
		expect(events[0]).toBe("probe1:start");
		expect(events).toContain("probeFree:start");
		expect(events.indexOf("probe1:end")).toBeLessThan(
			events.indexOf("mutPkg:start"),
		);
		expect(events.indexOf("probe1:end")).toBeLessThan(
			events.indexOf("probe2:start"),
		);
		expect(events.indexOf("probe1:end")).toBeLessThan(
			events.indexOf("scanPkg:start"),
		);
	});

	test("markCommitted clears re-armed cancelling state so committed job ends succeeded", async () => {
		let releaseCommit!: () => void;
		const commitBarrier = new Promise<void>((r) => {
			releaseCommit = r;
		});

		const job = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			lockScope: "pkg-db",
			run: async (ctx) => {
				await Bun.sleep(15);
				ctx.deferCancel();
				await commitBarrier;
				ctx.setPhase("verifying", "immediate");
				ctx.markCommitted?.();
			},
		});

		await supervisor.cancelJob(job.jobId);
		await Bun.sleep(30);
		expect(db.getJob(job.jobId)?.status).toBe("running");

		releaseCommit();
		await Bun.sleep(30);

		const finalRecord = db.getJob(job.jobId);
		expect(finalRecord?.status).toBe("succeeded");
		expect(finalRecord?.progressPct).toBe(100);
	});

	test("onCommitGuardChanged emits edge-deduped transitions across setPhase, deferCancel, throw, unsubscribe, and overlapping multi-lane jobs", async () => {
		const events: boolean[] = [];
		const unsub = supervisor.onCommitGuardChanged((active) => {
			events.push(active);
		});

		let releasePhase!: () => void;
		const phaseGate = new Promise<void>((r) => {
			releasePhase = r;
		});

		// 1) setPhase("committing", "commit-guarded") -> setProgress (no emit) -> setPhase("verifying", "immediate")
		supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				ctx.setProgress(50);
				await phaseGate;
				ctx.setPhase("verifying", "immediate");
			},
		});

		await Bun.sleep(20);
		expect(events).toEqual([true]);

		releasePhase();
		await Bun.sleep(20);
		expect(events).toEqual([true, false]);

		// 2) deferCancel() + throw (.finally() clears guard)
		let releaseThrow!: () => void;
		const throwGate = new Promise<void>((r) => {
			releaseThrow = r;
		});
		supervisor.submit({
			domain: "cleaner",
			kind: "pkg_clean",
			lane: "mutation",
			run: async (ctx) => {
				ctx.deferCancel();
				await throwGate;
				throw new Error("boom during commit");
			},
		});

		await Bun.sleep(20);
		expect(events).toEqual([true, false, true]);

		releaseThrow();
		await Bun.sleep(20);
		expect(events).toEqual([true, false, true, false]);

		// 3) 2 overlapping multi-lane commit-guarded jobs
		let releaseLane1!: () => void;
		let releaseLane2!: () => void;
		const gate1 = new Promise<void>((r) => {
			releaseLane1 = r;
		});
		const gate2 = new Promise<void>((r) => {
			releaseLane2 = r;
		});

		supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await gate1;
			},
		});
		await Bun.sleep(15);
		expect(events).toEqual([true, false, true, false, true]);

		supervisor.submit({
			domain: "firmware-drivers",
			kind: "fw_probe_commit",
			lane: "probe",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await gate2;
			},
		});
		await Bun.sleep(15);
		// Second commit-guarded job must not re-emit true
		expect(events).toEqual([true, false, true, false, true]);

		releaseLane1();
		await Bun.sleep(15);
		// First job finishing while second is still guarded must not emit false
		expect(events).toEqual([true, false, true, false, true]);

		releaseLane2();
		await Bun.sleep(15);
		expect(events).toEqual([true, false, true, false, true, false]);

		// 4) unsubscribe stops further notifications
		unsub();
		supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				ctx.setPhase("verifying", "immediate");
			},
		});
		await Bun.sleep(20);
		expect(events).toEqual([true, false, true, false, true, false]);
	});

	test("ctx.isCancelled tracks start -> cancelJob -> deferCancel -> CommandFailed -> verifying -> markCommitted", async () => {
		// 1) start -> cancelJob -> deferCancel -> CommandFailed => job 'failed'
		let releaseCancel1!: () => void;
		const gate1 = new Promise<void>((r) => {
			releaseCancel1 = r;
		});
		let seenAtStart: boolean | undefined;
		let seenAfterCancel: boolean | undefined;
		let seenSignalAfterDefer: boolean | undefined;
		let seenAfterDefer: boolean | undefined;

		const job1 = supervisor.submit({
			domain: "firmware-drivers",
			kind: "fw_apply",
			lane: "mutation",
			run: async (ctx) => {
				seenAtStart = ctx.isCancelled?.();
				await gate1;
				seenAfterCancel = ctx.isCancelled?.();
				ctx.deferCancel();
				seenSignalAfterDefer = ctx.signal.aborted;
				seenAfterDefer = ctx.isCancelled?.();
				throw new AppError("CommandFailed", "boom");
			},
		});
		await Bun.sleep(15);
		await supervisor.cancelJob(job1.jobId);
		releaseCancel1();
		await Bun.sleep(20);

		expect(seenAtStart).toBe(false);
		expect(seenAfterCancel).toBe(true);
		expect(seenSignalAfterDefer).toBe(true);
		expect(seenAfterDefer).toBe(false);
		expect(db.getJob(job1.jobId)?.status).toBe("failed");

		// 2) cancel while immediate -> commit-guarded defers cancel -> setPhase('verifying', 'immediate') -> CommandFailed => job 'cancelled'
		let releaseCancel2!: () => void;
		const gate2 = new Promise<void>((r) => {
			releaseCancel2 = r;
		});
		let seenGuardedSignal: boolean | undefined;
		let seenGuardedCancelled: boolean | undefined;
		let seenVerifyingCancelled: boolean | undefined;

		const job2 = supervisor.submit({
			domain: "firmware-drivers",
			kind: "fw_apply",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("preparing", "immediate");
				await gate2;
				ctx.setPhase("committing", "commit-guarded");
				seenGuardedSignal = ctx.signal.aborted;
				seenGuardedCancelled = ctx.isCancelled?.();
				ctx.setPhase("verifying", "immediate");
				seenVerifyingCancelled = ctx.isCancelled?.();
				throw new AppError("CommandFailed", "verify boom");
			},
		});
		await Bun.sleep(15);
		await supervisor.cancelJob(job2.jobId);
		releaseCancel2();
		await Bun.sleep(20);

		expect(seenGuardedSignal).toBe(true);
		expect(seenGuardedCancelled).toBe(false);
		expect(seenVerifyingCancelled).toBe(true);
		expect(db.getJob(job2.jobId)?.status).toBe("cancelled");

		// 3) markCommitted -> late cancelJob => isCancelled stays false and job 'succeeded'
		let releaseCommit3!: () => void;
		const gate3 = new Promise<void>((r) => {
			releaseCommit3 = r;
		});
		let seenAfterMarkCommitted: boolean | undefined;

		const job3 = supervisor.submit({
			domain: "firmware-drivers",
			kind: "fw_apply",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				ctx.markCommitted?.();
				ctx.setPhase("verifying", "immediate");
				await gate3;
				seenAfterMarkCommitted = ctx.isCancelled?.();
			},
		});
		await Bun.sleep(15);
		await supervisor.cancelJob(job3.jobId);
		releaseCommit3();
		await Bun.sleep(20);

		expect(seenAfterMarkCommitted).toBe(false);
		expect(db.getJob(job3.jobId)?.status).toBe("succeeded");
	});

	test("cancelAllOnShutdown unblocks promptly on async immediate -> commit-guarded transition via deferCancel or setPhase", async () => {
		// Subcase A: async queueMicrotask(() => ctx.deferCancel()) triggered by abort signal
		const gateA = createDeferred();
		let releaseA: (() => void) | undefined = gateA.resolve;
		try {
			const jobA = supervisor.submit({
				domain: "updates",
				kind: "pkg_upgrade",
				lane: "mutation",
				run: async (ctx) => {
					ctx.setPhase("preparing", "immediate");
					ctx.signal.addEventListener(
						"abort",
						() => queueMicrotask(() => ctx.deferCancel()),
						{ once: true },
					);
					await gateA.promise;
				},
			});
			await Bun.sleep(10);

			const outcomeA = await Promise.race([
				supervisor.cancelAllOnShutdown().then(() => "returned" as const),
				Bun.sleep(80).then(() => "timed-out" as const),
			]);
			expect(outcomeA).toBe("returned");
			expect(supervisor.hasActiveCommitGuardedJob()).toBe(true);
			expect(db.getJob(jobA.jobId)?.status).toBe("running");
			expect(db.getJob(jobA.jobId)?.cancelMode).toBe("commit-guarded");

			const waitPromiseA = supervisor.waitForCommitGuardedJobs();
			gateA.resolve();
			releaseA = undefined;
			await waitPromiseA;
			await Bun.sleep(10);
			expect(supervisor.hasActiveCommitGuardedJob()).toBe(false);
			expect(db.getJob(jobA.jobId)?.status).toBe("succeeded");
		} finally {
			releaseA?.();
		}

		// Subcase B: async setPhase("committing", "commit-guarded") after abort on helper tick
		const gateB = createDeferred();
		let releaseB: (() => void) | undefined = gateB.resolve;
		try {
			const jobB = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				run: async (ctx) => {
					ctx.setPhase("preparing", "immediate");
					setTimeout(() => ctx.setPhase("committing", "commit-guarded"), 10);
					await gateB.promise;
				},
			});
			await Bun.sleep(2);

			const outcomeB = await Promise.race([
				supervisor.cancelAllOnShutdown().then(() => "returned" as const),
				Bun.sleep(80).then(() => "timed-out" as const),
			]);
			expect(outcomeB).toBe("returned");
			expect(supervisor.hasActiveCommitGuardedJob()).toBe(true);
			expect(db.getJob(jobB.jobId)?.status).toBe("running");
			expect(db.getJob(jobB.jobId)?.cancelMode).toBe("commit-guarded");

			gateB.resolve();
			releaseB = undefined;
			await supervisor.waitForCommitGuardedJobs();
			await Bun.sleep(10);
			expect(db.getJob(jobB.jobId)?.status).toBe("succeeded");
		} finally {
			releaseB?.();
		}
	});

	test("cancelAllOnShutdown unblocks when second job transitions commit-guarded while another is already commit-guarded, still draining remaining immediate jobs", async () => {
		const gateA = createDeferred();
		const gateB = createDeferred();
		const gateC = createDeferred();
		let finishedC = false;

		try {
			const jobA = supervisor.submit({
				domain: "updates",
				kind: "pkg_upgrade",
				lane: "mutation",
				run: async (ctx) => {
					ctx.setPhase("committing", "commit-guarded");
					await gateA.promise;
				},
			});
			const jobB = supervisor.submit({
				domain: "storage",
				kind: "scan",
				lane: "scan",
				run: async (ctx) => {
					ctx.setPhase("preparing", "immediate");
					ctx.signal.addEventListener(
						"abort",
						() =>
							setTimeout(
								() => ctx.setPhase("committing", "commit-guarded"),
								10,
							),
						{ once: true },
					);
					await gateB.promise;
				},
			});
			const jobC = supervisor.submit({
				domain: "telemetry",
				kind: "probe",
				lane: "telemetry",
				run: async () => {
					await gateC.promise;
					finishedC = true;
				},
			});

			setTimeout(() => gateC.resolve(), 25);
			await Bun.sleep(5);

			const outcome = await Promise.race([
				supervisor.cancelAllOnShutdown().then(() => "returned" as const),
				Bun.sleep(120).then(() => "timed-out" as const),
			]);
			expect(outcome).toBe("returned");
			expect(finishedC).toBe(true);
			expect(db.getJob(jobC.jobId)?.status).toBe("cancelled");
			expect(supervisor.hasActiveCommitGuardedJob()).toBe(true);
			expect(db.getJob(jobA.jobId)?.cancelMode).toBe("commit-guarded");
			expect(db.getJob(jobB.jobId)?.cancelMode).toBe("commit-guarded");
		} finally {
			gateA.resolve();
			gateB.resolve();
			gateC.resolve();
			await supervisor.waitForCommitGuardedJobs();
			await Bun.sleep(10);
		}
	});

	test("cancelAllOnShutdown supports reopen-abort immediate -> commit-guarded -> verifying(immediate) across repeated shutdowns", async () => {
		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((r) => {
			releaseCommit = r;
		});
		let releaseVerifying!: () => void;
		const verifyingGate = new Promise<void>((r) => {
			releaseVerifying = r;
		});

		try {
			const job = supervisor.submit({
				domain: "firmware-drivers",
				kind: "fw_apply",
				lane: "mutation",
				run: async (ctx) => {
					ctx.setPhase("preparing", "immediate");
					ctx.signal.addEventListener(
						"abort",
						() =>
							setTimeout(
								() => ctx.setPhase("committing", "commit-guarded"),
								10,
							),
						{ once: true },
					);
					await commitGate;
					ctx.setPhase("verifying", "immediate");
					await verifyingGate;
				},
			});
			await Bun.sleep(5);

			const firstShutdown = await Promise.race([
				supervisor.cancelAllOnShutdown().then(() => "returned" as const),
				Bun.sleep(80).then(() => "timed-out" as const),
			]);
			expect(firstShutdown).toBe("returned");
			expect(supervisor.hasActiveCommitGuardedJob()).toBe(true);

			// Reopen window -> commit finishes -> verifies immediately -> second shutdown must await cancelled exit cleanly
			releaseCommit();
			await Bun.sleep(15);
			expect(db.getJob(job.jobId)?.phase).toBe("verifying");
			expect(db.getJob(job.jobId)?.cancelMode).toBe("immediate");

			setTimeout(() => releaseVerifying(), 20);
			const secondShutdown = await Promise.race([
				supervisor.cancelAllOnShutdown().then(() => "returned" as const),
				Bun.sleep(120).then(() => "timed-out" as const),
			]);
			expect(secondShutdown).toBe("returned");
			await Bun.sleep(10);
			expect(db.getJob(job.jobId)?.status).toBe("cancelled");
		} finally {
			releaseCommit();
			releaseVerifying();
			await supervisor.waitForCommitGuardedJobs();
			await Bun.sleep(10);
		}
	});
});
