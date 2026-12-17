import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { AppError } from "#shared/errors.ts";
import type { JobLogBatchEvent } from "#shared/schemas/system.ts";
import { PruneDatabase } from "./db";
import { EngineEventBus } from "./event-bus";
import { acquireInstanceLock } from "./instance-lock";
import { JobSupervisor } from "./jobs";
import { TrashService } from "./trash";

describe("PruneDatabase & JobSupervisor", () => {
	let sandboxDir: string;
	let db: PruneDatabase;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-engine-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		db = new PruneDatabase(join(sandboxDir, "prune.db"));
	});

	afterEach(() => {
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("initializes WAL, foreign_keys, incremental auto_vacuum, and 0600 permissions", () => {
		const pragmas = db.getPragmaState();
		const st = statSync(db.dbPath);

		expect(pragmas.journalMode).toBe("wal");
		expect(pragmas.autoVacuum).toBe(2); // INCREMENTAL
		expect(pragmas.foreignKeys).toBe(true);
		expect(st.mode & 0o777).toBe(0o600);
	});

	test("exposes typed repository methods for snapshots, jobs, logs, and trash items", () => {
		const now = Date.now();
		db.saveScanSnapshot(
			"cleaner-preview",
			"system",
			{ ok: true },
			10,
			5,
			1,
			now,
		);
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);
		expect(db.countScanSnapshots("cleaner-preview")).toBe(1);
		expect(db.countScanSnapshots()).toBe(1);
		expect(
			db.getLatestScanSnapshot<{ ok: boolean }>("cleaner-preview", "system"),
		).toEqual({ ok: true });

		db.insertJob({
			id: "job_repo_1",
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "none",
			status: "queued",
			cancelMode: "immediate",
			progressPct: 0,
			argvPreview: ["prune-clean"],
			createdAt: now,
			ownerPid: process.pid,
		});
		db.updateJobProgress("job_repo_1", 42);
		expect(db.getJob("job_repo_1")?.progressPct).toBe(42);

		db.updateJobState({
			id: "job_repo_1",
			status: "running",
			cancelMode: "commit-guarded",
			progressPct: 50,
			phase: "committing",
			startedAt: now,
		});
		const updatedJob = db.getJob("job_repo_1");
		expect(updatedJob?.status).toBe("running");
		expect(updatedJob?.cancelMode).toBe("commit-guarded");
		expect(updatedJob?.phase).toBe("committing");

		const logEntry = db.appendJobLog({
			jobId: "job_repo_1",
			seq: 1,
			stream: "stdout",
			line: "auth Bearer secret-token-123",
			ts: now,
		});
		expect(logEntry.line).not.toContain("secret-token-123");
		expect(db.getJobLogs("job_repo_1")[0]?.line).toBe(logEntry.line);

		db.insertTrashItem({
			id: "tr_repo_1",
			jobId: "job_repo_1",
			originalPath: join(sandboxDir, "orig"),
			stagedPath: join(sandboxDir, "staged"),
			sizeBytes: 123,
			isDir: false,
			status: "staging",
			createdAt: now,
			expiresAt: now + 10_000,
		});
		expect(db.listIncompleteTrashItems()).toEqual([
			{
				id: "tr_repo_1",
				originalPath: join(sandboxDir, "orig"),
				stagedPath: join(sandboxDir, "staged"),
				status: "staging",
			},
		]);

		db.applyTrashReconciliation([
			{ id: "tr_repo_1", status: "missing", resolvedAt: now },
		]);
		expect(db.listIncompleteTrashItems()).toEqual([]);
		expect(db.listTrashItems(true)[0]?.status).toBe("missing");

		expect(db.interruptStaleJobs(now + 1)).toBe(1);
		expect(db.getJob("job_repo_1")?.status).toBe("interrupted");
	});

	test("persists and updates typed settings", () => {
		const defaults = db.getSettings();
		expect(defaults.privilegeLeaseTimeout).toBe("10m");
		expect(defaults.keepInTray).toBe(false);

		const updated = db.updateSettings({
			privilegeLeaseTimeout: "5m",
			keepInTray: true,
		});
		expect(updated.privilegeLeaseTimeout).toBe("5m");
		expect(updated.keepInTray).toBe(true);
		expect(db.getSettings().keepInTray).toBe(true);
	});

	test("deduplicates active jobs and enforces probe waiting-for-lock against mutation", async () => {
		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);

		let releaseMutation!: () => void;
		const mutationBarrier = new Promise<void>((resolve) => {
			releaseMutation = resolve;
		});

		const mut = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "mut:dnf",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await mutationBarrier;
			},
		});

		const deduped = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			dedupeKey: "mut:dnf",
			run: async () => {},
		});
		expect(deduped.deduplicated).toBe(true);
		expect(deduped.jobId).toBe(mut.jobId);

		// Commit-guarded cannot be cancelled
		await expect(supervisor.cancelJob(mut.jobId)).rejects.toThrow(AppError);

		let probeRan = false;
		const probe = supervisor.submit({
			domain: "updates",
			kind: "update_check",
			lane: "probe",
			needsPackageLock: true,
			run: async () => {
				probeRan = true;
			},
		});

		expect(db.getJob(probe.jobId)?.status).toBe("waiting-for-lock");
		expect(probeRan).toBe(false);

		// Unrelated probe (lockScope: 'none') must NOT be starved by waiting-for-lock pkg-db probe.
		let cleanerProbeRan = false;
		const cleanerProbe = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_preview",
			lane: "probe",
			lockScope: "none",
			run: async () => {
				cleanerProbeRan = true;
			},
		});
		await Bun.sleep(20);
		expect(cleanerProbeRan).toBe(true);
		expect(db.getJob(cleanerProbe.jobId)?.status).toBe("succeeded");

		releaseMutation();
		await Bun.sleep(40);

		expect(db.getJob(mut.jobId)?.status).toBe("succeeded");
		expect(db.getJob(probe.jobId)?.status).toBe("succeeded");
		expect(probeRan).toBe(true);
	});

	test("handles priority undo bypass and cancel_deferred race", async () => {
		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);

		let releaseActive!: () => void;
		const activeBarrier = new Promise<void>((r) => {
			releaseActive = r;
		});

		const guarded = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			lockScope: "pkg-db",
			onCancel: async () => {
				// Simulate helper transitioning to committing right as cancel arrives.
			},
			run: async (ctx) => {
				// Simulate cancel arriving just before commit-guarded phase.
				await Bun.sleep(15);
				ctx.deferCancel();
				expect(supervisor.hasActiveCommitGuardedJob()).toBe(true);
				await activeBarrier;
			},
		});

		// Trigger cancel while still 'immediate' (before 15ms deferCancel).
		const cancelling = await supervisor.cancelJob(guarded.jobId);
		expect(cancelling.status).toBe("cancelling");

		// Wait for deferCancel() inside run() to revert status -> running (commit-guarded).
		await Bun.sleep(30);
		const reverted = db.getJob(guarded.jobId);
		expect(reverted?.status).toBe("running");
		expect(reverted?.cancelMode).toBe("commit-guarded");

		// Fill mutation queue to 10, verify 11th non-priority fails with QueueFull,
		// while priority: true (restoreTrashItems) succeeds.
		for (let i = 0; i < 10; i++) {
			supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				run: async () => {},
			});
		}
		expect(() =>
			supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				run: async () => {},
			}),
		).toThrow(AppError);

		const undo = supervisor.submit({
			domain: "cleaner",
			kind: "trash_restore",
			lane: "mutation",
			priority: true,
			run: async () => {},
		});
		expect(db.getJob(undo.jobId)?.status).toBe("queued");

		const waitPromise = supervisor.waitForCommitGuardedJobs();
		releaseActive();
		await waitPromise;
		await Bun.sleep(40);
		expect(db.getJob(guarded.jobId)?.status).toBe("succeeded");
		expect(db.getJob(undo.jobId)?.status).toBe("succeeded");
	});

	test("completes aborted job as succeeded or failed after ctx.deferCancel()", async () => {
		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);

		let signalWasAborted = false;
		let releaseSuccess!: () => void;
		const successBarrier = new Promise<void>((r) => {
			releaseSuccess = r;
		});

		const deferredSuccess = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				await Bun.sleep(15);
				signalWasAborted = ctx.signal.aborted;
				ctx.deferCancel();
				await successBarrier;
			},
		});

		// Cancel without custom onCancel -> triggers controller.abort()
		await supervisor.cancelJob(deferredSuccess.jobId);
		await Bun.sleep(30);
		expect(signalWasAborted).toBe(true);
		expect(db.getJob(deferredSuccess.jobId)?.status).toBe("running");
		expect(db.getJob(deferredSuccess.jobId)?.cancelMode).toBe("commit-guarded");

		releaseSuccess();
		await Bun.sleep(30);
		expect(db.getJob(deferredSuccess.jobId)?.status).toBe("succeeded");
		expect(db.getJob(deferredSuccess.jobId)?.progressPct).toBe(100);

		let releaseFailure!: () => void;
		const failureBarrier = new Promise<void>((r) => {
			releaseFailure = r;
		});
		const deferredFailure = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				await Bun.sleep(15);
				ctx.deferCancel();
				await failureBarrier;
				throw new AppError("CommandFailed", "commit boom");
			},
		});

		await supervisor.cancelJob(deferredFailure.jobId);
		await Bun.sleep(30);
		releaseFailure();
		await Bun.sleep(30);
		expect(db.getJob(deferredFailure.jobId)?.status).toBe("failed");
		expect(db.getJob(deferredFailure.jobId)?.errorCode).toBe("CommandFailed");
	});

	test("marks job cancelled on post-commit AppError('Cancelled') and re-arms deferred cancel on setPhase('immediate')", async () => {
		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);

		let releasePostCommitCancel!: () => void;
		const postCommitBarrier = new Promise<void>((r) => {
			releasePostCommitCancel = r;
		});
		const postCommitCancel = supervisor.submit({
			domain: "overview",
			kind: "one_tap",
			lane: "mutation",
			run: async (ctx) => {
				await Bun.sleep(15);
				ctx.deferCancel();
				await postCommitBarrier;
				throw new AppError("Cancelled", "post-commit cleanup cancelled");
			},
		});

		await supervisor.cancelJob(postCommitCancel.jobId);
		await Bun.sleep(30);
		expect(db.getJob(postCommitCancel.jobId)?.status).toBe("running");
		expect(db.getJob(postCommitCancel.jobId)?.cancelMode).toBe(
			"commit-guarded",
		);

		releasePostCommitCancel();
		await Bun.sleep(30);
		const cancelledJob = db.getJob(postCommitCancel.jobId);
		expect(cancelledJob?.status).toBe("cancelled");
		expect(cancelledJob?.errorCode).toBeUndefined();
		expect(cancelledJob?.errorMessage).toBeUndefined();

		let signalAbortedAfterRearm = false;
		let releaseRearm!: () => void;
		const rearmBarrier = new Promise<void>((r) => {
			releaseRearm = r;
		});
		const rearmJob = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				await Bun.sleep(15);
				ctx.deferCancel();
				await rearmBarrier;
				ctx.setPhase("verifying", "immediate");
				signalAbortedAfterRearm = ctx.signal.aborted;
			},
		});

		await supervisor.cancelJob(rearmJob.jobId);
		await Bun.sleep(30);
		releaseRearm();
		await Bun.sleep(30);
		expect(signalAbortedAfterRearm).toBe(true);
		const rearmedRecord = db.getJob(rearmJob.jobId);
		expect(rearmedRecord?.status).toBe("cancelled");
		expect(rearmedRecord?.errorCode).toBeUndefined();
	});

	test("cancelAllOnShutdown awaits immediate jobs settlement, falls back when onCancel throws, and skips commit-guarded transitions", async () => {
		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);

		const abortJob = supervisor.submit({
			domain: "storage",
			kind: "storage_scan",
			lane: "scan",
			run: async (ctx) => {
				await new Promise<void>((resolve) => {
					if (ctx.signal.aborted) {
						resolve();
						return;
					}
					ctx.signal.addEventListener("abort", () => resolve(), { once: true });
				});
				await Bun.sleep(25);
			},
		});

		let onCancelCleanupDone = false;
		let releaseOnCancelRun!: () => void;
		const onCancelJob = supervisor.submit({
			domain: "telemetry",
			kind: "telemetry_sample",
			lane: "probe",
			onCancel: async () => {
				await Bun.sleep(15);
				onCancelCleanupDone = true;
				releaseOnCancelRun();
			},
			run: async () => {
				await new Promise<void>((resolve) => {
					releaseOnCancelRun = resolve;
				});
				await Bun.sleep(20);
			},
		});

		const throwingOnCancelJob = supervisor.submit({
			domain: "firmware-drivers",
			kind: "fwupd_probe",
			lane: "probe",
			onCancel: async () => {
				throw new Error("onCancel failed");
			},
			run: async (ctx) => {
				await new Promise<void>((resolve) => {
					if (ctx.signal.aborted) {
						resolve();
						return;
					}
					ctx.signal.addEventListener("abort", () => resolve(), { once: true });
				});
				await Bun.sleep(15);
			},
		});

		// Queued job on scan lane (behind abortJob)
		const queuedJob = supervisor.submit({
			domain: "storage",
			kind: "storage_scan",
			lane: "scan",
			run: async () => {},
		});

		// Job that transitions to commit-guarded inside onCancel must NOT be awaited
		let releaseGuarded!: () => void;
		let guardedCtx!: { deferCancel: () => void };
		const guardedJob = supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			onCancel: async () => {
				guardedCtx.deferCancel();
			},
			run: async (ctx) => {
				guardedCtx = ctx;
				await new Promise<void>((resolve) => {
					releaseGuarded = resolve;
				});
			},
		});

		await Bun.sleep(15);
		await supervisor.cancelAllOnShutdown();

		expect(onCancelCleanupDone).toBe(true);
		for (const id of [
			abortJob.jobId,
			onCancelJob.jobId,
			throwingOnCancelJob.jobId,
			queuedJob.jobId,
		]) {
			const record = db.getJob(id);
			expect(record?.status).toBe("cancelled");
			expect(record?.finishedAt).toBeDefined();
		}

		expect(supervisor.hasActiveCommitGuardedJob()).toBe(true);
		expect(db.getJob(guardedJob.jobId)?.status).toBe("running");

		const waitPromise = supervisor.waitForCommitGuardedJobs();
		releaseGuarded();
		await waitPromise;
		await Bun.sleep(20);
		expect(db.getJob(guardedJob.jobId)?.status).toBe("succeeded");
	});

	test("rolls up >24h telemetry_samples, caps scan_snapshots at 5, and sets action_history.job_id NULL on job expiry", () => {
		const now = Date.now();
		const oldTs = now - 26 * 60 * 60 * 1000;
		const bucketTs = Math.floor(oldTs / 300_000) * 300_000;

		const makeSample = (
			ts: number,
			cpuPct: number,
			memUsedBytes: number,
			diskReadBps: number,
			diskWriteBps: number,
			tempMaxMc: number,
		) => ({
			ts,
			cpuPct,
			perCorePct: [],
			loadAvg: [0, 0, 0] as [number, number, number],
			memUsedBytes,
			memAvailBytes: 2000,
			memTotalBytes: memUsedBytes + 2000,
			swapUsedBytes: 0,
			swapTotalBytes: 0,
			psiCpuSome: 1,
			psiMemSome: 0,
			psiIoSome: 0,
			diskReadBps,
			diskWriteBps,
			netRxBps: 0,
			netTxBps: 0,
			tempMaxMc,
			tempLimitMc: null,
			fanMaxRpm: null,
			topProcesses: [],
			failedUnits: [],
			journalUsageBytes: 0,
			inspector: { accountingBasis: "procfs" as const, timestamp: ts },
		});

		db.recordTelemetrySample(
			makeSample(bucketTs + 1000, 20, 1000, 100, 200, 50_000),
		);
		db.recordTelemetrySample(
			makeSample(bucketTs + 2000, 40, 2000, 300, 400, 72_000),
		);

		for (let i = 1; i <= 7; i++) {
			db.saveScanSnapshot("storage-root", "/home/user", {}, 0, 0, 0, now + i);
		}

		const oldJobTs = now - 100 * 24 * 60 * 60 * 1000;
		db.insertJob({
			id: "job_old",
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			status: "succeeded",
			cancelMode: "immediate",
			progressPct: 100,
			argvPreview: [],
			createdAt: oldJobTs,
		});
		for (let i = 0; i < 500; i++) {
			db.insertJob({
				id: `job_newer_${i}`,
				domain: "storage",
				kind: "scan",
				lane: "scan",
				status: "succeeded",
				cancelMode: "immediate",
				progressPct: 100,
				argvPreview: [],
				createdAt: now + i,
			});
		}
		db.recordActionHistory({
			id: "act_1",
			jobId: "job_old",
			domain: "updates",
			actionType: "pkg_upgrade",
			summary: "Upgraded",
			bytesDelta: 0,
			rollbackRef: null,
			inspector: { timestamp: oldJobTs },
			status: "succeeded",
			createdAt: oldJobTs,
		});

		db.pruneRetention(now);

		const rollups = db.queryTelemetrySamples("5m", bucketTs, 10);
		expect(rollups.length).toBe(1);
		expect(rollups[0]?.cpuPct).toBe(30);
		expect(rollups[0]?.tempMaxMc).toBe(72_000);

		const rawSamples = db.queryTelemetrySamples("raw", 0, 100);
		expect(rawSamples.length).toBe(0);

		expect(db.countScanSnapshots("storage-root", "/home/user")).toBe(5);

		expect(db.getJob("job_old")).toBeNull();
		const history = db.getActionHistory(10);
		expect(history.length).toBe(1);
		expect(history[0]?.jobId).toBeNull();
	});

	test("appends single [truncated] marker past 2,000 job_logs lines", async () => {
		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);
		const res = supervisor.submit({
			domain: "storage",
			kind: "scan",
			lane: "scan",
			run: async (ctx) => {
				for (let i = 1; i <= 2005; i++) {
					ctx.log("stdout", `entry ${i}`);
				}
			},
		});
		await Bun.sleep(40);
		const logs = db.getJobLogs(res.jobId);
		expect(logs.length).toBe(2001);
		expect(logs[2000]?.stream).toBe("meta");
		expect(logs[2000]?.line).toContain("truncated");
	});

	test("enforces single-instance socket lock and forwards activate signal", async () => {
		const sockPath = join(sandboxDir, "instance.sock");
		let activated = 0;
		const primary = await acquireInstanceLock(() => {
			activated += 1;
		}, sockPath);
		expect(primary.acquired).toBe(true);

		const secondary = await acquireInstanceLock(undefined, sockPath);
		expect(secondary.acquired).toBe(false);
		await Bun.sleep(20);
		expect(activated).toBe(1);

		await primary.release();
		expect(existsSync(sockPath)).toBe(false);
	});

	test("reconciles stale active jobs to interrupted on startup and redacts action history", () => {
		const now = Date.now();
		db.insertJob({
			id: "job_stale",
			domain: "storage",
			kind: "scan",
			lane: "scan",
			status: "running",
			cancelMode: "immediate",
			progressPct: 0,
			argvPreview: [],
			errorMessage: "Bearer leaked-secret",
			createdAt: now,
		});

		// Verify recordActionHistory redacts sensitive text in summary and inspector.
		db.recordActionHistory({
			id: "act_redact",
			jobId: "job_stale",
			domain: "updates",
			actionType: "pkg_upgrade",
			summary: "Updated repo using https://alice:s3cr3t@example.com/repo",
			bytesDelta: 0,
			rollbackRef: "snap:1-2",
			inspector: {
				timestamp: now,
				notes: "token=tok_abc123",
			},
			status: "succeeded",
			createdAt: now,
		});

		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);
		const summary = supervisor.reconcileOnStartup();

		expect(summary).toEqual({ interruptedJobs: 1 });
		const staleJob = db.getJob("job_stale");
		expect(staleJob?.status).toBe("interrupted");
		expect(staleJob?.errorMessage).not.toContain("leaked-secret");

		const history = db.getActionHistory(10);
		expect(history[0]?.summary).not.toContain("s3cr3t");
		expect(history[0]?.inspector.notes).not.toContain("tok_abc123");
	});

	test("coalesces jobLogBatch events", async () => {
		const bus = new EngineEventBus();
		const batches: JobLogBatchEvent[] = [];
		bus.attachSink({
			jobUpdated: () => {},
			jobLogBatch: (b) => batches.push(b),
			storageTreeDelta: () => {},
			telemetryTick: () => {},
			privilegeStateChanged: () => {},
			trashUpdated: () => {},
			oneTapProgress: () => {},
		});

		for (let i = 1; i <= 5; i++) {
			bus.publishJobLog({
				id: i,
				jobId: "job_1",
				seq: i,
				stream: "stdout",
				line: `line ${i}`,
				ts: Date.now(),
			});
		}

		expect(batches.length).toBe(0);
		await Bun.sleep(150);
		expect(batches.length).toBe(1);
		expect(batches[0]?.entries.length).toBe(5);
	});

	test("TrashService.reconcileOnStartup handles all 4 staging and 3 copied cases and emits trashUpdated", () => {
		const now = Date.now();
		const bus = new EngineEventBus();
		const trashUpdates: Array<{ pendingCount: number; totalBytes: number }> =
			[];
		bus.attachSink({
			jobUpdated: () => {},
			jobLogBatch: () => {},
			storageTreeDelta: () => {},
			telemetryTick: () => {},
			privilegeStateChanged: () => {},
			trashUpdated: (payload) => trashUpdates.push(payload),
			oneTapProgress: () => {},
		});
		const trashService = new TrashService(db, bus);

		db.insertJob({
			id: "job_trash_rec",
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			status: "interrupted",
			cancelMode: "immediate",
			progressPct: 0,
			argvPreview: [],
			createdAt: now,
		});

		// 4 staging cases (including nested dir cleanup)
		const origBoth = join(sandboxDir, "orig-both");
		const stagedBothDir = join(sandboxDir, "staged-both-dir");
		writeFileSync(origBoth, "original");
		mkdirSync(stagedBothDir, { recursive: true });
		writeFileSync(join(stagedBothDir, "nested.txt"), "partial-copy");

		const stagedOnly = join(sandboxDir, "staged-only");
		writeFileSync(stagedOnly, "moved");

		const origOnly = join(sandboxDir, "orig-only");
		writeFileSync(origOnly, "untouched");

		// 3 copied cases (including directory preservation)
		const copiedDirOrig = join(sandboxDir, "copied-dir-orig");
		const copiedDirStaged = join(sandboxDir, "copied-dir-staged");
		mkdirSync(copiedDirOrig, { recursive: true });
		mkdirSync(copiedDirStaged, { recursive: true });
		writeFileSync(join(copiedDirStaged, "important.txt"), "preserve-me");

		const copiedOrigOnly = join(sandboxDir, "copied-orig-only");
		writeFileSync(copiedOrigOnly, "still-at-orig");

		const insertItem = (
			id: string,
			originalPath: string,
			stagedPath: string,
			sizeBytes: number,
			isDir: boolean,
			status: "staging" | "copied",
		) => {
			db.insertTrashItem({
				id,
				jobId: "job_trash_rec",
				originalPath,
				stagedPath,
				sizeBytes,
				isDir,
				status,
				createdAt: now,
				expiresAt: now + 10_000,
			});
		};

		// staging 4 cases
		insertItem("st_both", origBoth, stagedBothDir, 8, true, "staging");
		insertItem(
			"st_staged",
			join(sandboxDir, "gone-orig"),
			stagedOnly,
			5,
			false,
			"staging",
		);
		insertItem(
			"st_orig",
			origOnly,
			join(sandboxDir, "gone-staged"),
			9,
			false,
			"staging",
		);
		insertItem(
			"st_missing",
			join(sandboxDir, "missing-a"),
			join(sandboxDir, "missing-b"),
			1,
			false,
			"staging",
		);

		// copied 3 cases
		insertItem(
			"cp_staged",
			copiedDirOrig,
			copiedDirStaged,
			200,
			true,
			"copied",
		);
		insertItem(
			"cp_orig",
			copiedOrigOnly,
			join(sandboxDir, "cp-gone-staged"),
			15,
			false,
			"copied",
		);
		insertItem(
			"cp_missing",
			join(sandboxDir, "cp-missing-a"),
			join(sandboxDir, "cp-missing-b"),
			1,
			false,
			"copied",
		);

		const summary = trashService.reconcileOnStartup();
		expect(summary).toEqual({
			cleanedPartialStaging: 1,
			recoveredTrashItems: 2,
			missingTrashItems: 2,
		});

		expect(existsSync(stagedBothDir)).toBe(false);
		expect(existsSync(origBoth)).toBe(true);
		expect(existsSync(join(copiedDirStaged, "important.txt"))).toBe(true);

		const statuses = new Map(
			db.listTrashItems(true).map((item) => [item.id, item.status]),
		);
		expect(statuses.get("st_both")).toBe("failed");
		expect(statuses.get("st_staged")).toBe("staged");
		expect(statuses.get("st_orig")).toBe("cancelled");
		expect(statuses.get("st_missing")).toBe("missing");
		expect(statuses.get("cp_staged")).toBe("staged");
		expect(statuses.get("cp_orig")).toBe("cancelled");
		expect(statuses.get("cp_missing")).toBe("missing");

		expect(trashUpdates.length).toBe(1);
		expect(trashUpdates[0]).toEqual({ pendingCount: 2, totalBytes: 205 });
	});

	test("TrashService.startRestore and startPurge execute priority/mutation jobs cleanly", async () => {
		const origXdgDataHome = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = join(sandboxDir, "xdg-data");

		try {
			const bus = new EngineEventBus();
			const supervisor = new JobSupervisor(db, bus);
			const trashService = new TrashService(db, bus);

			const fileA = join(sandboxDir, "restore-me.txt");
			const fileB = join(sandboxDir, "purge-me.txt");
			writeFileSync(fileA, "keep");
			writeFileSync(fileB, "drop");

			db.insertJob({
				id: "job_stage_seed",
				domain: "storage",
				kind: "trash_stage",
				lane: "mutation",
				status: "succeeded",
				cancelMode: "immediate",
				progressPct: 100,
				argvPreview: [],
				createdAt: Date.now(),
			});

			const staged = trashService.stagePaths("job_stage_seed", "storage", [
				fileA,
				fileB,
			]);
			const itemA = staged.stagedItems[0];
			const itemB = staged.stagedItems[1];
			if (!itemA || !itemB) throw new Error("Expected 2 staged items");

			const restoreJob = trashService.startRestore(supervisor, [itemA.id]);
			const purgeJob = trashService.startPurge(supervisor, [itemB.id]);

			await Bun.sleep(60);

			expect(db.getJob(restoreJob.jobId)?.status).toBe("succeeded");
			expect(db.getJob(restoreJob.jobId)?.kind).toBe("trash_restore");
			expect(existsSync(fileA)).toBe(true);

			expect(db.getJob(purgeJob.jobId)?.status).toBe("succeeded");
			expect(db.getJob(purgeJob.jobId)?.kind).toBe("trash_purge");
			expect(existsSync(itemB.stagedPath)).toBe(false);

			const byId = new Map(
				db.listTrashItems(true).map((item) => [item.id, item.status]),
			);
			expect(byId.get(itemA.id)).toBe("restored");
			expect(byId.get(itemB.id)).toBe("purged");
		} finally {
			if (origXdgDataHome === undefined) {
				delete process.env.XDG_DATA_HOME;
			} else {
				process.env.XDG_DATA_HOME = origXdgDataHome;
			}
		}
	});
});
