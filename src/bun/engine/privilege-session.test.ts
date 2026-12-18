/**
 * @file privilege-session.test.ts
 * @description Unit tests for `PrivilegeSessionManager` lease lifecycle, job context bridging, and transport teardown.
 * @architecture Tests `src/bun/engine/privilege-session.ts` using mock `HelperTransport` implementations.
 * @agent_note Run via `bun run test`; verifies AbortSignal listener cleanup and `TERMINATE_SIGKILL_GRACE_MS` escalation.
 */

import { describe, expect, test } from "bun:test";
import { AppError } from "#shared/errors.ts";
import type {
	CancelMode,
	JobPhase,
	PrivilegeStatusDto,
} from "#shared/schemas/system.ts";
import { EngineEventBus } from "./event-bus";
import type { JobExecutionContext } from "./jobs";
import {
	createSubprocessTransport,
	type HelperProcessHandle,
	type HelperTransport,
	PrivilegeSessionManager,
	TERMINATE_SIGKILL_GRACE_MS,
} from "./privilege-session";

function createTestJobContext(jobId = "job_test_bridge") {
	const controller = new AbortController();
	let activeListeners = 0;
	let totalAdded = 0;
	let totalRemoved = 0;
	const origSignal = controller.signal;
	const trackedSignal = {
		get aborted() {
			return origSignal.aborted;
		},
		get reason() {
			return origSignal.reason;
		},
		onabort: null,
		throwIfAborted: () => origSignal.throwIfAborted(),
		addEventListener: (
			type: string,
			listener: EventListenerOrEventListenerObject,
			options?: boolean | AddEventListenerOptions,
		) => {
			if (type === "abort") {
				activeListeners += 1;
				totalAdded += 1;
			}
			origSignal.addEventListener(type, listener, options);
		},
		removeEventListener: (
			type: string,
			listener: EventListenerOrEventListenerObject,
			options?: boolean | EventListenerOptions,
		) => {
			if (type === "abort") {
				activeListeners = Math.max(0, activeListeners - 1);
				totalRemoved += 1;
			}
			origSignal.removeEventListener(type, listener, options);
		},
		dispatchEvent: (event: Event) => origSignal.dispatchEvent(event),
	} as unknown as AbortSignal;

	const phases: Array<{ phase: JobPhase; cancelMode?: CancelMode }> = [];
	const logs: Array<{ stream: "stdout" | "stderr" | "meta"; line: string }> =
		[];
	const progresses: number[] = [];
	let deferCancelCalls = 0;

	const ctx: JobExecutionContext = {
		jobId,
		signal: trackedSignal,
		setProgress: (pct) => progresses.push(pct),
		setPhase: (phase, cancelMode) => phases.push({ phase, cancelMode }),
		deferCancel: () => {
			deferCancelCalls += 1;
		},
		log: (stream, line) => logs.push({ stream, line }),
	};

	return {
		ctx,
		controller,
		phases,
		logs,
		progresses,
		get deferCancelCalls() {
			return deferCancelCalls;
		},
		get activeListeners() {
			return activeListeners;
		},
		get totalAdded() {
			return totalAdded;
		},
		get totalRemoved() {
			return totalRemoved;
		},
	};
}

describe("PrivilegeSessionManager", () => {
	test("refuses pkexec when helper is not installed", async () => {
		const bus = new EngineEventBus();
		const mgr = new PrivilegeSessionManager(bus);
		mgr.configure({
			helperInstalled: false,
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		expect(mgr.getStatus().state).toBe("unavailable");
		await expect(
			mgr.execute("session", {
				action: "journal_vacuum",
				params: { retention: "7d" },
			}),
		).rejects.toThrow(AppError);
	});

	test("detects AgentMissing on exit 127", async () => {
		const bus = new EngineEventBus();
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let exitCb: ((code: number, stderr: string) => void) | undefined;
				setTimeout(() => exitCb?.(127, "No authentication agent found"), 10);
				return {
					sendLine: () => {},
					onFrame: () => {},
					onExit: (cb) => {
						exitCb = cb;
					},
					close: () => {},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: false,
			leaseTimeout: "10m",
		});

		try {
			await mgr.execute("session", { action: "ping" });
			expect.unreachable();
		} catch (e) {
			expect(e).toBeInstanceOf(AppError);
			expect((e as AppError).code).toBe("AgentMissing");
		}
	});

	test("executes mocked NDJSON session request and locks cleanly", async () => {
		const bus = new EngineEventBus();
		const sentLines: string[] = [];
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 999 });
				}, 5);
				return {
					sendLine: (line) => {
						sentLines.push(line);
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action !== "shutdown") {
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { pong: true },
								});
							}, 5);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const res = await mgr.execute("session", { action: "ping" });
		expect(res.pong).toBe(true);
		expect(mgr.getStatus().state).toBe("unlocked");

		const locked = await mgr.lock();
		expect(locked.state).toBe("locked");
		expect(sentLines.some((l) => l.includes('"shutdown"'))).toBe(true);
	});

	test("serializes concurrent execute calls and rejects oversized frames without hanging", async () => {
		const bus = new EngineEventBus();
		const completedOrder: string[] = [];
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 1001 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						const delay = req.action === "journal_vacuum" ? 25 : 5;
						setTimeout(() => {
							completedOrder.push(req.action);
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data:
									req.action === "ping"
										? { pong: true }
										: { exitCode: 0, stdoutLines: 1 },
							});
						}, delay);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const [r1, r2] = await Promise.all([
			mgr.execute("session", {
				action: "journal_vacuum",
				params: { retention: "7d" },
			}),
			mgr.execute("session", { action: "ping" }),
		]);
		expect(r1.exitCode).toBe(0);
		expect(r2.pong).toBe(true);
		expect(completedOrder).toEqual(["journal_vacuum", "ping"]);

		await expect(
			mgr.execute("session", {
				action: "pkg_remove_orphans",
				params: {
					manager: "pacman",
					expected_packages: ["a".repeat(70_000)],
				},
			}),
		).rejects.toMatchObject({ code: "ValidationError" });

		await mgr.lock({ force: true });
	});

	test("guards lock() during commit-guarded phase, handles cancel_deferred, id:'unknown', redaction, and exit 127 post-ready", async () => {
		const bus = new EngineEventBus();
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				let exitCb: ((code: number, stderr: string) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 2002 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "pkg_upgrade") {
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "committing",
								cancel_mode: "commit-guarded",
							});
							frameCb?.({
								type: "log",
								id: req.id,
								stream: "stderr",
								line: "Authorization: Bearer super-secret-token",
							});
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 0, stdoutLines: 3 },
								});
							}, 35);
						} else if (req.action === "coredump_clean") {
							frameCb?.({
								type: "error",
								id: "unknown",
								code: "ValidationError",
								message: "Invalid JSON with token=secret123",
							});
						} else if (req.action === "pkg_clean_cache") {
							setTimeout(() => exitCb?.(127, "command not found"), 5);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: (cb) => {
						exitCb = cb;
					},
					close: () => {},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const logs: string[] = [];
		let capturedReqId = "";
		let deferredNotified = false;
		const p = mgr.execute("session", {
			action: "pkg_upgrade",
			params: { manager: "dnf" },
			onRequestId: (id) => {
				capturedReqId = id;
			},
			onLog: (_s, line) => logs.push(line),
			onCancelDeferred: () => {
				deferredNotified = true;
			},
		});

		await Bun.sleep(15);
		expect(mgr.getStatus().commitGuardedActive).toBe(true);
		await expect(mgr.lock()).rejects.toMatchObject({ code: "CommitGuarded" });
		expect(mgr.cancelRequest(capturedReqId)).toBe(false);
		expect(deferredNotified).toBe(true);

		const commitRes = await p;
		expect(commitRes.exitCode).toBe(0);
		expect(logs[0]).not.toContain("super-secret-token");

		// id:'unknown' rejects instead of hanging + redacts message
		await expect(
			mgr.execute("session", {
				action: "coredump_clean",
				params: { expected_count: 1 },
			}),
		).rejects.toMatchObject({ code: "ValidationError" });

		// Post-ready exit 127 maps to CommandFailed, never AgentMissing
		await expect(
			mgr.execute("session", {
				action: "pkg_clean_cache",
				params: { manager: "dnf", mode: "old" },
			}),
		).rejects.toMatchObject({ code: "CommandFailed" });
	});

	test("keeps single helper spawn across runTask steps under after-task lease", async () => {
		const bus = new EngineEventBus();
		let spawnCount = 0;
		const actions: string[] = [];
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				spawnCount += 1;
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 3003 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						actions.push(req.action);
						setTimeout(() => {
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: { snapshotId: 10 },
							});
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		await mgr.runTask("session", async (ctx) => {
			await ctx.execute({
				action: "snapshot_create_pre",
				params: { tool: "snapper", job_id: "job_test_task" },
			});
			expect(mgr.getStatus().inUse).toBe(true);
			expect(mgr.getStatus().expiresAt).toBeNull();
			await expect(mgr.lock()).rejects.toMatchObject({ code: "LockBusy" });
			await ctx.execute({
				action: "pkg_upgrade",
				params: { manager: "dnf" },
			});
			await ctx.execute({
				action: "snapshot_create_post",
				params: { tool: "snapper", job_id: "job_test_task", pre_id: 10 },
			});
		});

		expect(spawnCount).toBe(1);
		expect(actions).toEqual([
			"snapshot_create_pre",
			"pkg_upgrade",
			"snapshot_create_post",
		]);
		expect(mgr.getStatus().state).toBe("locked");
	});

	test("computes monotonic remainingMs immune to wall-clock Date.now jumps", async () => {
		const bus = new EngineEventBus();
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 4004 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						setTimeout(() => {
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: {},
							});
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "5m",
		});

		await mgr.execute("session", { action: "ping" });

		const originalNow = Date.now;
		Date.now = () => originalNow() + 600_000;
		try {
			const status = mgr.getStatus();
			expect(status.state).toBe("unlocked");
			expect(status.remainingMs).not.toBeNull();
			expect(status.remainingMs ?? 0).toBeGreaterThan(290_000);
			expect(status.remainingMs ?? 0).toBeLessThanOrEqual(300_000);
		} finally {
			Date.now = originalNow;
			await mgr.lock({ force: true });
		}
	});

	test("installHelper blocks immutable OS, maps PolkitDenied/AgentMissing, and succeeds with verified payload", async () => {
		const bus = new EngineEventBus();
		const capturedScripts: string[] = [];
		let nextExit = 0;
		let nextStderr = "";
		const nextStdout = JSON.stringify({
			ok: true,
			updatedFiles: ["/usr/lib/prune/prune_helper_core.py"],
		});

		const mgr = new PrivilegeSessionManager(bus, undefined, async (script) => {
			capturedScripts.push(script);
			return { exitCode: nextExit, stdout: nextStdout, stderr: nextStderr };
		});

		await expect(
			mgr.installHelper({ isImmutableOs: true, hasPkexec: true }),
		).rejects.toMatchObject({ code: "ImmutableOs" });

		await expect(
			mgr.installHelper({ isImmutableOs: false, hasPkexec: false }),
		).rejects.toMatchObject({ code: "HelperNotInstalled" });

		nextExit = 126;
		nextStderr = "Error executing command as another user: Not authorized";
		await expect(
			mgr.installHelper({ isImmutableOs: false, hasPkexec: true }),
		).rejects.toMatchObject({ code: "PolkitDenied" });

		nextExit = 127;
		nextStderr = "No authentication agent found";
		await expect(
			mgr.installHelper({ isImmutableOs: false, hasPkexec: true }),
		).rejects.toMatchObject({ code: "AgentMissing" });

		nextExit = 0;
		nextStderr = "";
		const okRes = await mgr.installHelper({
			isImmutableOs: false,
			hasPkexec: true,
		});
		expect(okRes.updatedFiles).toEqual(["/usr/lib/prune/prune_helper_core.py"]);
		expect(capturedScripts).toHaveLength(3);
		expect(capturedScripts[2]).toContain("run_embedded_installer");
		expect(capturedScripts[2]).toContain("dev.prune.linux.policy");
	});

	test("executeForJob rejects immediately when signal already aborted without spawning", async () => {
		const bus = new EngineEventBus();
		let spawnCalls = 0;
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				spawnCalls += 1;
				throw new Error("should not spawn");
			},
		};
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const job = createTestJobContext();
		job.controller.abort();

		await expect(
			mgr.executeForJob("session", job.ctx, { action: "ping" }),
		).rejects.toMatchObject({ code: "Cancelled" });
		expect(spawnCalls).toBe(0);
		expect(job.activeListeners).toBe(0);
	});

	test("executeForJob wires phases, logs, and optional forwardProgress to JobExecutionContext", async () => {
		const bus = new EngineEventBus();
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 5001 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						setTimeout(() => {
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							frameCb?.({
								type: "progress",
								id: req.id,
								pct: 45,
								message: "Vacuuming",
							});
							frameCb?.({
								type: "log",
								id: req.id,
								stream: "stdout",
								line: "Vacuuming done",
							});
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: { exitCode: 0, stdoutLines: 1 },
							});
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const job = createTestJobContext();
		const res = await mgr.executeForJob("session", job.ctx, {
			action: "journal_vacuum",
			params: { retention: "7d" },
			forwardProgress: true,
		});

		expect(res.exitCode).toBe(0);
		expect(job.phases).toEqual([
			{ phase: "preparing", cancelMode: "immediate" },
		]);
		expect(job.progresses).toEqual([45]);
		expect(job.logs).toEqual([{ stream: "stdout", line: "Vacuuming done" }]);
		expect(job.activeListeners).toBe(0);
		expect(job.totalAdded).toBe(1);
		expect(job.totalRemoved).toBe(1);
	});

	test("executeForJob aborts cleanly during pre-ready Polkit prompt and closes orphaned handle", async () => {
		const bus = new EngineEventBus();
		let closeCount = 0;
		let lateFrameCb: ((f: Record<string, unknown>) => void) | undefined;
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				return {
					sendLine: () => {},
					onFrame: (cb) => {
						lateFrameCb = cb;
					},
					onExit: () => {},
					close: () => {
						closeCount += 1;
					},
				};
			},
		};
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const job = createTestJobContext();
		const promise = mgr.executeForJob("session", job.ctx, { action: "ping" });

		await Bun.sleep(10);
		job.controller.abort();

		await expect(promise).rejects.toMatchObject({ code: "Cancelled" });
		// Even if a late ready frame arrives, session must stay locked.
		lateFrameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 5002 });
		expect(closeCount).toBe(1);
		expect(mgr.getStatus().state).toBe("locked");
		expect(job.activeListeners).toBe(0);
	});

	test("executeForJob closes orphaned handle when aborted while transport.spawn is pending", async () => {
		const bus = new EngineEventBus();
		let closeCount = 0;
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				await Bun.sleep(30);
				return {
					sendLine: () => {},
					onFrame: () => {},
					onExit: () => {},
					close: () => {
						closeCount += 1;
					},
				};
			},
		};
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const job = createTestJobContext();
		const promise = mgr.executeForJob("session", job.ctx, { action: "ping" });
		await Bun.sleep(5);
		job.controller.abort();

		await expect(promise).rejects.toMatchObject({ code: "Cancelled" });
		await Bun.sleep(40);
		expect(closeCount).toBe(1);
		expect(mgr.getStatus().state).toBe("locked");
		expect(job.activeListeners).toBe(0);
	});

	test("executeForJob cancels active immediate request and defers commit-guarded request via ctx.signal", async () => {
		const bus = new EngineEventBus();
		const sentActions: string[] = [];
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 5003 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						sentActions.push(req.action);
						if (req.action === "cancel" && req.target_id) {
							frameCb?.({
								type: "error",
								id: req.target_id,
								code: "Cancelled",
								message: "Command cancelled",
							});
						} else if (req.action === "pkg_upgrade") {
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "committing",
								cancel_mode: "commit-guarded",
							});
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 0, stdoutLines: 1 },
								});
							}, 30);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		// Case 1: immediate cancel
		const job1 = createTestJobContext("job_imm");
		const p1 = mgr.executeForJob("session", job1.ctx, {
			action: "journal_vacuum",
			params: { retention: "7d" },
		});
		await Bun.sleep(15);
		job1.controller.abort();
		await expect(p1).rejects.toMatchObject({ code: "Cancelled" });
		expect(sentActions).toContain("cancel");
		expect(job1.activeListeners).toBe(0);

		// Case 2: commit-guarded deferCancel
		const job2 = createTestJobContext("job_guard");
		const p2 = mgr.executeForJob("session", job2.ctx, {
			action: "pkg_upgrade",
			params: { manager: "dnf" },
		});
		await Bun.sleep(15);
		job2.controller.abort();
		const res2 = await p2;
		expect(res2.exitCode).toBe(0);
		expect(job2.deferCancelCalls).toBe(1);
		expect(job2.activeListeners).toBe(0);

		await mgr.lock({ force: true });
	});

	test("runJobTask supports allowAfterAbort cleanup step and leaks zero abort listeners across steps", async () => {
		const bus = new EngineEventBus();
		let spawnCount = 0;
		const executedActions: string[] = [];
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				spawnCount += 1;
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 5004 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "shutdown") return;
						if (req.action === "cancel" && req.target_id) {
							frameCb?.({
								type: "error",
								id: req.target_id,
								code: "Cancelled",
								message: "Command cancelled",
							});
							return;
						}
						executedActions.push(req.action);
						if (req.action === "snapshot_create_pre") {
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 0, snapshotId: 77 },
								});
							}, 5);
						} else if (req.action === "snapshot_create_post") {
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 0, snapshotId: 78 },
								});
							}, 5);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const job = createTestJobContext("job_multi_step");
		let postId: number | string | undefined;

		await expect(
			mgr.runJobTask("session", job.ctx, async (priv) => {
				const pre = await priv.execute({
					action: "snapshot_create_pre",
					params: { tool: "snapper", job_id: job.ctx.jobId },
				});
				try {
					const upgradePromise = priv.execute({
						action: "pkg_upgrade",
						params: { manager: "dnf" },
					});
					await Bun.sleep(10);
					job.controller.abort();
					await upgradePromise;
				} finally {
					const post = await priv.execute({
						action: "snapshot_create_post",
						params: {
							tool: "snapper",
							job_id: job.ctx.jobId,
							pre_id: Number(pre.snapshotId),
							failed: true,
						},
						allowAfterAbort: true,
					});
					postId = post.snapshotId;
				}
			}),
		).rejects.toMatchObject({ code: "Cancelled" });

		expect(spawnCount).toBe(1);
		expect(executedActions).toEqual([
			"snapshot_create_pre",
			"pkg_upgrade",
			"snapshot_create_post",
		]);
		expect(postId).toBe(78);
		expect(mgr.getStatus().state).toBe("locked");
		expect(job.activeListeners).toBe(0);
		expect(job.totalAdded).toBe(2);
		expect(job.totalRemoved).toBe(2);
	});

	test("executeForJob with allowAfterAbort omits cancelMode in ctx.setPhase and skips ctx.deferCancel", async () => {
		const bus = new EngineEventBus();
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 5005 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						setTimeout(() => {
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "committing",
								cancel_mode: "commit-guarded",
							});
							frameCb?.({
								type: "cancel_deferred",
								id: req.id,
							});
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: { exitCode: 0, snapshotId: 79 },
							});
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const job = createTestJobContext("job_allow_after_abort_guard");
		const reqPhases: Array<{ phase: JobPhase; cancelMode?: CancelMode }> = [];
		let reqDeferredCalls = 0;

		const res = await mgr.executeForJob("session", job.ctx, {
			action: "snapshot_create_post",
			params: {
				tool: "snapper",
				job_id: job.ctx.jobId,
				pre_id: 77,
				failed: true,
			},
			allowAfterAbort: true,
			onPhase: (phase, cancelMode) => reqPhases.push({ phase, cancelMode }),
			onCancelDeferred: () => {
				reqDeferredCalls += 1;
			},
		});

		expect(res.snapshotId).toBe(79);
		expect(job.phases).toEqual([
			{ phase: "preparing", cancelMode: undefined },
			{ phase: "committing", cancelMode: undefined },
		]);
		expect(job.deferCancelCalls).toBe(0);
		expect(reqPhases).toEqual([
			{ phase: "preparing", cancelMode: "immediate" },
			{ phase: "committing", cancelMode: "commit-guarded" },
		]);
		expect(reqDeferredCalls).toBe(1);
	});

	test("createSubprocessTransport spawns parameterized argv and envOverride over NDJSON", async () => {
		const bus = new EngineEventBus();
		const script = [
			'process.stdout.write(JSON.stringify({type:"ready",protocol:1,mode:"session",pid:process.pid})+"\\n");',
			'const dec=new TextDecoder();let buf="";',
			'(async()=>{for await(const c of Bun.stdin.stream()){buf+=dec.decode(c);let nl;while((nl=buf.indexOf("\\n"))!==-1){const l=buf.slice(0,nl).trim();buf=buf.slice(nl+1);if(!l)continue;const r=JSON.parse(l);if(r.action==="ping"){process.stdout.write(JSON.stringify({type:"result",id:r.id,ok:true,data:{pong:process.env.PRUNE_SUBPROCESS_TEST==="1"}})+"\\n");}else if(r.action==="shutdown"){process.exit(0);}}}})();',
		].join("");
		const transport = createSubprocessTransport(
			(_scope, helperPath) => [process.execPath, "-e", script, helperPath],
			{ PRUNE_SUBPROCESS_TEST: "1" },
		);

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const res = await mgr.execute("session", { action: "ping" });
		expect(res.pong).toBe(true);
	});

	test("ignores late onExit and onFrame from aborted or closed handles after a second session starts", async () => {
		const bus = new EngineEventBus();
		const handles: Array<{
			emitFrame: (f: Record<string, unknown>) => void;
			emitExit: (code: number, stderr: string) => void;
			lastReqId: string | null;
		}> = [];

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				let exitCb: ((code: number, stderr: string) => void) | undefined;
				const idx = handles.length;
				const state = {
					emitFrame: (f: Record<string, unknown>) => frameCb?.(f),
					emitExit: (code: number, stderr: string) => exitCb?.(code, stderr),
					lastReqId: null as string | null,
				};
				handles.push(state);

				if (idx > 0) {
					setTimeout(() => {
						frameCb?.({
							type: "ready",
							protocol: 1,
							mode: "session",
							pid: 6000 + idx,
						});
					}, 5);
				}

				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						state.lastReqId = req.id;
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: (cb) => {
						exitCb = cb;
					},
					close: () => {},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		// 1. Pre-ready abort on first handle (handles[0]), then open second session (handles[1]).
		const job1 = createTestJobContext("job_aborted_pre_ready");
		const p1 = mgr.executeForJob("session", job1.ctx, { action: "ping" });
		await Bun.sleep(5);
		job1.controller.abort();
		await expect(p1).rejects.toMatchObject({ code: "Cancelled" });

		const p2 = mgr.execute("session", { action: "ping" });
		await Bun.sleep(15);
		expect(handles).toHaveLength(2);
		expect(handles[1]?.lastReqId).not.toBeNull();

		// Late frame and exit from aborted handles[0] must not clobber handles[1] or its activeWaiter.
		handles[0]?.emitFrame({
			type: "error",
			id: "unknown",
			code: "ValidationError",
			message: "stale error",
		});
		handles[0]?.emitExit(1, "late exit after pre-ready abort");

		expect(mgr.getStatus().state).toBe("unlocked");
		handles[1]?.emitFrame({
			type: "result",
			id: handles[1]?.lastReqId,
			ok: true,
			data: { pong: true },
		});
		await expect(p2).resolves.toEqual({ pong: true });

		// 2. Lock handles[1], open third session (handles[2]), then emit late frame/exit from handles[1].
		await mgr.lock({ force: true });
		const p3 = mgr.execute("session", { action: "ping" });
		await Bun.sleep(15);
		expect(handles).toHaveLength(3);
		expect(handles[2]?.lastReqId).not.toBeNull();

		handles[1]?.emitFrame({
			type: "error",
			id: "unknown",
			code: "ValidationError",
			message: "stale closed-handle error",
		});
		handles[1]?.emitExit(0, "");

		expect(mgr.getStatus().state).toBe("unlocked");
		handles[2]?.emitFrame({
			type: "result",
			id: handles[2]?.lastReqId,
			ok: true,
			data: { pong: true },
		});
		await expect(p3).resolves.toEqual({ pong: true });

		await mgr.lock({ force: true });
	});

	test("passes { terminate: true } on pre-ready abort (post-spawn and mid-spawn) and omits it on graceful lock()", async () => {
		const bus = new EngineEventBus();
		const closeCalls: Array<{
			handleIdx: number;
			opts: { terminate?: boolean } | undefined;
		}> = [];
		let spawnIdx = 0;

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				const idx = spawnIdx++;
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				if (idx === 1) {
					// Mid-spawn abort test: delay spawn resolution.
					await Bun.sleep(30);
				} else if (idx === 2) {
					// Post-ready graceful lock test: emit ready.
					setTimeout(() => {
						frameCb?.({
							type: "ready",
							protocol: 1,
							mode: "session",
							pid: 7002,
						});
					}, 5);
				}
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						setTimeout(() => {
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: { pong: true },
							});
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: (opts?: { terminate?: boolean }) => {
						closeCalls.push({ handleIdx: idx, opts });
					},
				};
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		// 1. Post-spawn pre-ready abort
		const jobPostSpawn = createTestJobContext("job_post_spawn_abort");
		const pPostSpawn = mgr.executeForJob("session", jobPostSpawn.ctx, {
			action: "ping",
		});
		await Bun.sleep(10);
		jobPostSpawn.controller.abort();
		await expect(pPostSpawn).rejects.toMatchObject({ code: "Cancelled" });

		// 2. Mid-spawn pre-ready abort
		const jobMidSpawn = createTestJobContext("job_mid_spawn_abort");
		const pMidSpawn = mgr.executeForJob("session", jobMidSpawn.ctx, {
			action: "ping",
		});
		await Bun.sleep(5);
		jobMidSpawn.controller.abort();
		await expect(pMidSpawn).rejects.toMatchObject({ code: "Cancelled" });
		await Bun.sleep(40);

		// 3. Post-ready execute + graceful lock()
		await expect(mgr.execute("session", { action: "ping" })).resolves.toEqual({
			pong: true,
		});
		await mgr.lock();

		expect(closeCalls).toEqual([
			{ handleIdx: 0, opts: { terminate: true } },
			{ handleIdx: 1, opts: { terminate: true } },
			{ handleIdx: 2, opts: undefined },
		]);
	});

	test("executeForJob pre-ready abort terminates stdin-ignoring subprocess promptly via SIGTERM", async () => {
		const bus = new EngineEventBus();
		const script = [
			"process.stdin.resume();",
			'process.stdout.write(JSON.stringify({type:"armed",pid:process.pid})+"\\n");',
			"const t=setInterval(()=>{},1000);",
		].join("");

		let childPid: number | undefined;
		let armedResolve: (() => void) | undefined;
		const armedPromise = new Promise<void>((resolve) => {
			armedResolve = resolve;
		});
		let exitResolve: ((code: number) => void) | undefined;
		const exitPromise = new Promise<number>((resolve) => {
			exitResolve = resolve;
		});

		const baseTransport = createSubprocessTransport(() => [
			process.execPath,
			"-e",
			script,
		]);
		const transport: HelperTransport = {
			async spawn(scope, helperPath) {
				const handle = await baseTransport.spawn(scope, helperPath);
				handle.onFrame((frame) => {
					if (frame.type === "armed") {
						childPid = Number(frame.pid);
						armedResolve?.();
					}
				});
				handle.onExit((code) => {
					exitResolve?.(code);
				});
				return handle;
			},
		};

		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const job = createTestJobContext("job_sigterm_abort");
		try {
			const execPromise = mgr.executeForJob("session", job.ctx, {
				action: "ping",
			});
			await armedPromise;
			const abortStart = performance.now();
			job.controller.abort();

			await expect(execPromise).rejects.toMatchObject({ code: "Cancelled" });
			const exitResult = await Promise.race([
				exitPromise.then((code) => ({ exited: true as const, code })),
				Bun.sleep(TERMINATE_SIGKILL_GRACE_MS).then(() => ({
					exited: false as const,
				})),
			]);
			const elapsedMs = performance.now() - abortStart;
			expect(exitResult.exited).toBe(true);
			expect(elapsedMs).toBeLessThan(TERMINATE_SIGKILL_GRACE_MS);
		} finally {
			if (childPid) {
				try {
					process.kill(childPid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		}
	});

	test("createSubprocessTransport close({ terminate: true }) escalates to SIGKILL when SIGTERM is trapped", async () => {
		const script = [
			'process.on("SIGTERM",()=>{});',
			"process.stdin.resume();",
			'process.stdout.write(JSON.stringify({type:"armed",pid:process.pid})+"\\n");',
			"const t=setInterval(()=>{},1000);",
		].join("");

		const transport = createSubprocessTransport(() => [
			process.execPath,
			"-e",
			script,
		]);
		const handle = await transport.spawn(
			"session",
			"/usr/lib/prune/prune-helper-session",
		);

		let childPid: number | undefined;
		let armedResolve: (() => void) | undefined;
		const armedPromise = new Promise<void>((resolve) => {
			armedResolve = resolve;
		});
		let exitResolve: ((code: number) => void) | undefined;
		const exitPromise = new Promise<number>((resolve) => {
			exitResolve = resolve;
		});

		handle.onFrame((frame) => {
			if (frame.type === "armed") {
				childPid = Number(frame.pid);
				armedResolve?.();
			}
		});
		handle.onExit((code) => {
			exitResolve?.(code);
		});

		try {
			await armedPromise;
			const closeStart = performance.now();
			handle.close({ terminate: true });
			handle.close({ terminate: true });

			const exitResult = await Promise.race([
				exitPromise.then((code) => ({ exited: true as const, code })),
				Bun.sleep(TERMINATE_SIGKILL_GRACE_MS + 1000).then(() => ({
					exited: false as const,
				})),
			]);
			const elapsedMs = performance.now() - closeStart;
			expect(exitResult.exited).toBe(true);
			expect(elapsedMs).toBeGreaterThanOrEqual(TERMINATE_SIGKILL_GRACE_MS - 50);
			expect(elapsedMs).toBeLessThan(TERMINATE_SIGKILL_GRACE_MS + 1000);
		} finally {
			if (childPid) {
				try {
					process.kill(childPid, "SIGKILL");
				} catch {
					// Already exited.
				}
			}
		}
	});

	test("createSubprocessTransport close({ terminate: true }) is idempotent after process exits", async () => {
		const transport = createSubprocessTransport(() => [
			process.execPath,
			"-e",
			"process.exit(0);",
		]);
		const handle = await transport.spawn(
			"session",
			"/usr/lib/prune/prune-helper-session",
		);

		await new Promise<number>((resolve) => {
			handle.onExit((code) => resolve(code));
		});

		expect(() => {
			handle.close({ terminate: true });
			handle.close({ terminate: true });
		}).not.toThrow();
	});

	async function withTimerSpies<T>(
		fn: (timers: {
			setCalls: Array<{
				delay: number;
				handle: ReturnType<typeof setTimeout>;
				unrefCalled: boolean;
			}>;
			clearCalls: Array<ReturnType<typeof setTimeout>>;
		}) => Promise<T>,
	): Promise<T> {
		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		const setCalls: Array<{
			delay: number;
			handle: ReturnType<typeof setTimeout>;
			unrefCalled: boolean;
		}> = [];
		const clearCalls: Array<ReturnType<typeof setTimeout>> = [];

		globalThis.setTimeout = ((
			cb: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			const handle = origSetTimeout(cb, delay, ...args);
			const entry = {
				delay: Number(delay ?? 0),
				handle,
				unrefCalled: false,
			};
			const origUnref = (handle as { unref?: () => unknown }).unref;
			if (typeof origUnref === "function") {
				(handle as { unref: () => unknown }).unref = () => {
					entry.unrefCalled = true;
					return origUnref.call(handle);
				};
			}
			setCalls.push(entry);
			return handle;
		}) as typeof setTimeout;

		globalThis.clearTimeout = ((id?: ReturnType<typeof setTimeout>) => {
			if (id !== undefined) {
				clearCalls.push(id);
			}
			return origClearTimeout(id);
		}) as typeof clearTimeout;

		try {
			return await fn({ setCalls, clearCalls });
		} finally {
			for (const entry of setCalls) {
				if (entry.delay >= 60_000) {
					origClearTimeout(entry.handle);
				}
			}
			globalThis.setTimeout = origSetTimeout;
			globalThis.clearTimeout = origClearTimeout;
		}
	}

	function createEventRecordingBus() {
		const bus = new EngineEventBus();
		const privilegeEvents: PrivilegeStatusDto[] = [];
		bus.attachSink({
			jobUpdated: () => {},
			jobLogBatch: () => {},
			storageTreeDelta: () => {},
			telemetryTick: () => {},
			privilegeStateChanged: (status) => {
				privilegeEvents.push(status);
			},
			trashUpdated: () => {},
			oneTapProgress: () => {},
		});
		return { bus, privilegeEvents };
	}

	test("TDD 1: openSession failures never arm idle timers or emit non-null expiresAt across execute/runTask/job wrappers", async () => {
		const cases = [
			{
				label: "PolkitDenied (126)",
				leaseTimeout: "5m" as const,
				exitCode: 126,
				stderr: "Dismissed",
				expectedCode: "PolkitDenied" as const,
				abortBeforeReady: false,
			},
			{
				label: "AgentMissing (127)",
				leaseTimeout: "10m" as const,
				exitCode: 127,
				stderr: "No authentication agent found",
				expectedCode: "AgentMissing" as const,
				abortBeforeReady: false,
			},
			{
				label: "Pre-ready Cancelled",
				leaseTimeout: "15m" as const,
				exitCode: 0,
				stderr: "",
				expectedCode: "Cancelled" as const,
				abortBeforeReady: true,
			},
		];

		const runners = [
			"execute",
			"executeForJob",
			"runTask",
			"runJobTask",
		] as const;

		for (const c of cases) {
			const applicableRunners = c.abortBeforeReady
				? (["executeForJob", "runJobTask"] as const)
				: runners;
			for (const runner of applicableRunners) {
				await withTimerSpies(async (timers) => {
					const { bus, privilegeEvents } = createEventRecordingBus();
					const { ctx, controller } = createTestJobContext(`job_${runner}`);

					const transport: HelperTransport = {
						async spawn(): Promise<HelperProcessHandle> {
							let exitCb: ((code: number, stderr: string) => void) | undefined;
							if (c.abortBeforeReady) {
								setTimeout(() => controller.abort(), 5);
							} else {
								setTimeout(() => exitCb?.(c.exitCode, c.stderr), 5);
							}
							return {
								sendLine: () => {},
								onFrame: () => {},
								onExit: (cb) => {
									exitCb = cb;
								},
								close: () => {},
							};
						},
					};

					const mgr = new PrivilegeSessionManager(bus, transport);
					mgr.configure({
						helperInstalled: true,
						helperPath: "/usr/lib/prune/prune-helper-session",
						polkitAgentDetected: true,
						leaseTimeout: c.leaseTimeout,
					});

					let caught: unknown;
					try {
						if (runner === "execute") {
							await mgr.execute("session", { action: "ping" });
						} else if (runner === "executeForJob") {
							await mgr.executeForJob("session", ctx, { action: "ping" });
						} else if (runner === "runTask") {
							await mgr.runTask("session", (p) =>
								p.execute({ action: "ping" }),
							);
						} else {
							await mgr.runJobTask("session", ctx, (p) =>
								p.execute({ action: "ping" }),
							);
						}
						expect.unreachable(`${c.label} / ${runner} should have rejected`);
					} catch (err) {
						caught = err;
					}

					expect(caught).toBeInstanceOf(AppError);
					expect((caught as AppError).code).toBe(c.expectedCode);

					const longTimers = timers.setCalls.filter((t) => t.delay >= 60_000);
					expect(longTimers).toHaveLength(0);

					const lockedEvents = privilegeEvents.filter(
						(e) => e.state === "locked",
					);
					for (const ev of lockedEvents) {
						expect(ev.expiresAt).toBeNull();
						expect(ev.remainingMs).toBeNull();
						expect(ev.inUse).toBe(false);
					}

					const status = mgr.getStatus();
					expect(status.state).toBe("locked");
					expect(status.expiresAt).toBeNull();
					expect(status.remainingMs).toBeNull();
					expect(status.inUse).toBe(false);
				});
			}
		}
	});

	test("TDD 2: execute post-ready onExit(1, 'crash') under 10m rejects CommandFailed with zero post-exit long timers", async () => {
		await withTimerSpies(async (timers) => {
			const { bus, privilegeEvents } = createEventRecordingBus();
			let baselineAfterReady = 0;

			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let frameCb: ((f: Record<string, unknown>) => void) | undefined;
					let exitCb: ((code: number, stderr: string) => void) | undefined;
					setTimeout(() => frameCb?.({ type: "ready" }), 5);
					return {
						sendLine: () => {
							baselineAfterReady = timers.setCalls.length;
							setTimeout(() => exitCb?.(1, "crash"), 5);
						},
						onFrame: (cb) => {
							frameCb = cb;
						},
						onExit: (cb) => {
							exitCb = cb;
						},
						close: () => {},
					};
				},
			};

			const mgr = new PrivilegeSessionManager(bus, transport);
			mgr.configure({
				helperInstalled: true,
				helperPath: "/usr/lib/prune/prune-helper-session",
				polkitAgentDetected: true,
				leaseTimeout: "10m",
			});

			let caught: unknown;
			try {
				await mgr.execute("session", { action: "ping" });
				expect.unreachable();
			} catch (err) {
				caught = err;
			}

			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("CommandFailed");

			const postExitLongTimers = timers.setCalls
				.slice(baselineAfterReady)
				.filter((t) => t.delay >= 60_000);
			expect(postExitLongTimers).toHaveLength(0);

			const lockedEvents = privilegeEvents.filter((e) => e.state === "locked");
			expect(lockedEvents.length).toBeGreaterThan(0);
			for (const ev of lockedEvents) {
				expect(ev.expiresAt).toBeNull();
				expect(ev.inUse).toBe(false);
			}

			const status = mgr.getStatus();
			expect(status.state).toBe("locked");
			expect(status.expiresAt).toBeNull();
			expect(status.inUse).toBe(false);
		});
	});

	test("TDD 3: runTask step-1 unlock + step-2 post-ready onExit under 10m leaves zero post-exit timers and final locked bus event", async () => {
		await withTimerSpies(async (timers) => {
			const { bus, privilegeEvents } = createEventRecordingBus();
			let reqCount = 0;
			let baselineAfterStep2Start = 0;

			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let frameCb: ((f: Record<string, unknown>) => void) | undefined;
					let exitCb: ((code: number, stderr: string) => void) | undefined;
					setTimeout(() => frameCb?.({ type: "ready" }), 5);
					return {
						sendLine: (line) => {
							const parsed = JSON.parse(line) as { id: string };
							reqCount += 1;
							if (reqCount === 1) {
								setTimeout(
									() =>
										frameCb?.({
											type: "result",
											id: parsed.id,
											data: { ok: true },
										}),
									5,
								);
							} else {
								baselineAfterStep2Start = timers.setCalls.length;
								setTimeout(() => exitCb?.(1, "step2 crash"), 5);
							}
						},
						onFrame: (cb) => {
							frameCb = cb;
						},
						onExit: (cb) => {
							exitCb = cb;
						},
						close: () => {},
					};
				},
			};

			const mgr = new PrivilegeSessionManager(bus, transport);
			mgr.configure({
				helperInstalled: true,
				helperPath: "/usr/lib/prune/prune-helper-session",
				polkitAgentDetected: true,
				leaseTimeout: "10m",
			});

			let caught: unknown;
			try {
				await mgr.runTask("session", async (priv) => {
					await priv.execute({ action: "ping" });
					await priv.execute({ action: "ping" });
				});
				expect.unreachable();
			} catch (err) {
				caught = err;
			}

			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("CommandFailed");

			const postExitLongTimers = timers.setCalls
				.slice(baselineAfterStep2Start)
				.filter((t) => t.delay >= 60_000);
			expect(postExitLongTimers).toHaveLength(0);

			const lastEvent = privilegeEvents[privilegeEvents.length - 1];
			expect(lastEvent).toMatchObject({
				state: "locked",
				expiresAt: null,
				inUse: false,
			});
		});
	});

	test("TDD 4: idle post-ready onExit clears idleTimer and publishes locked with null expiresAt", async () => {
		await withTimerSpies(async (timers) => {
			const { bus, privilegeEvents } = createEventRecordingBus();
			let exitCb: ((code: number, stderr: string) => void) | undefined;

			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let frameCb: ((f: Record<string, unknown>) => void) | undefined;
					setTimeout(() => frameCb?.({ type: "ready" }), 5);
					return {
						sendLine: (line) => {
							const parsed = JSON.parse(line) as { id: string };
							setTimeout(
								() =>
									frameCb?.({
										type: "result",
										id: parsed.id,
										data: { ok: true },
									}),
								5,
							);
						},
						onFrame: (cb) => {
							frameCb = cb;
						},
						onExit: (cb) => {
							exitCb = cb;
						},
						close: () => {},
					};
				},
			};

			const mgr = new PrivilegeSessionManager(bus, transport);
			mgr.configure({
				helperInstalled: true,
				helperPath: "/usr/lib/prune/prune-helper-session",
				polkitAgentDetected: true,
				leaseTimeout: "10m",
			});

			await mgr.execute("session", { action: "ping" });

			const idleTimers = timers.setCalls.filter((t) => t.delay >= 60_000);
			const activeIdleTimer = idleTimers[idleTimers.length - 1];
			if (!activeIdleTimer) {
				throw new Error("Expected active idle timer");
			}
			expect(timers.clearCalls).not.toContain(activeIdleTimer.handle);

			exitCb?.(0, "");

			expect(timers.clearCalls).toContain(activeIdleTimer.handle);
			const lastEvent = privilegeEvents[privilegeEvents.length - 1];
			expect(lastEvent).toMatchObject({
				state: "locked",
				expiresAt: null,
				inUse: false,
			});
			expect(mgr.getStatus()).toMatchObject({
				state: "locked",
				expiresAt: null,
				inUse: false,
			});
		});
	});

	test("TDD 5: idleTimer.unref() is called and getStatus().expiresAt is non-null only when unlocked && !inUse", async () => {
		await withTimerSpies(async (timers) => {
			const { bus } = createEventRecordingBus();
			let statusDuringExecute: PrivilegeStatusDto | undefined;

			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let frameCb: ((f: Record<string, unknown>) => void) | undefined;
					setTimeout(() => frameCb?.({ type: "ready" }), 5);
					return {
						sendLine: (line) => {
							const parsed = JSON.parse(line) as { id: string; action: string };
							if (parsed.action === "shutdown") return;
							statusDuringExecute = mgr.getStatus();
							setTimeout(
								() =>
									frameCb?.({
										type: "result",
										id: parsed.id,
										data: { ok: true },
									}),
								5,
							);
						},
						onFrame: (cb) => {
							frameCb = cb;
						},
						onExit: () => {},
						close: () => {},
					};
				},
			};

			const mgr = new PrivilegeSessionManager(bus, transport);
			mgr.configure({
				helperInstalled: true,
				helperPath: "/usr/lib/prune/prune-helper-session",
				polkitAgentDetected: true,
				leaseTimeout: "10m",
			});

			// 1. During execute() activeWaiter
			await mgr.execute("session", { action: "ping" });
			expect(statusDuringExecute).toMatchObject({
				state: "unlocked",
				inUse: true,
				expiresAt: null,
				remainingMs: null,
			});

			// 2. Idle unlocked state: expiresAt non-null & idleTimer unref'd
			const idleStatus = mgr.getStatus();
			expect(idleStatus.state).toBe("unlocked");
			expect(idleStatus.inUse).toBe(false);
			expect(typeof idleStatus.expiresAt).toBe("number");
			expect(typeof idleStatus.remainingMs).toBe("number");

			const longTimers = timers.setCalls.filter((t) => t.delay >= 60_000);
			const lastLongTimer = longTimers[longTimers.length - 1];
			if (!lastLongTimer) {
				throw new Error("Expected long idle timer");
			}
			expect(lastLongTimer.unrefCalled).toBe(true);
			expect(
				(lastLongTimer.handle as { hasRef?: () => boolean }).hasRef?.(),
			).toBe(false);

			// 3. During runTask (inTaskLease = true)
			let statusBetweenTaskSteps: PrivilegeStatusDto | undefined;
			await mgr.runTask("session", async (priv) => {
				await priv.execute({ action: "ping" });
				statusBetweenTaskSteps = mgr.getStatus();
			});
			expect(statusBetweenTaskSteps).toMatchObject({
				state: "unlocked",
				inUse: true,
				expiresAt: null,
			});

			// 4. After lock()
			const lockedStatus = await mgr.lock();
			expect(lockedStatus).toMatchObject({
				state: "locked",
				inUse: false,
				expiresAt: null,
				remainingMs: null,
			});

			// 5. Under "after-task": expiresAt null during activeWaiter and after completion
			mgr.configure({
				helperInstalled: true,
				helperPath: "/usr/lib/prune/prune-helper-session",
				polkitAgentDetected: true,
				leaseTimeout: "after-task",
			});
			statusDuringExecute = undefined;
			await mgr.execute("session", { action: "ping" });
			expect(statusDuringExecute).toMatchObject({
				state: "unlocked",
				inUse: true,
				expiresAt: null,
			});
			expect(mgr.getStatus()).toMatchObject({
				state: "locked",
				inUse: false,
				expiresAt: null,
			});
		});
	});
});
