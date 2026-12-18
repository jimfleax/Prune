/**
 * @file privilege-session-ipc.test.ts
 * @description IPC integration tests between `PrivilegeSessionManager` and the real Python `ops/helper/prune-helper-session` script.
 * @architecture Exercises NDJSON framing, lease expiry, cancellation, and error mapping over `TestSandbox` without `pkexec`.
 * @agent_note Run via `bun run test`; requires `python3` and `ops/helper/prune-helper-session` in the workspace.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import {
	createTestSandbox,
	type TestSandbox,
} from "#bun/platform/test-shim.ts";
import type { CancelMode, JobPhase } from "#shared/schemas/system.ts";
import { EngineEventBus } from "./event-bus";
import type { JobExecutionContext } from "./jobs";
import {
	createSubprocessTransport,
	type HelperProcessHandle,
	type HelperTransport,
	MAX_NDJSON_FRAME_BYTES,
	PrivilegeSessionManager,
} from "./privilege-session";

const HELPER_SESSION_SCRIPT = resolve(
	process.cwd(),
	"ops/helper/prune-helper-session",
);

function createLiveTransport(
	sandbox: TestSandbox,
	hooks?: {
		onSpawn?: () => void;
		onFrame?: (frame: Record<string, unknown>) => void;
	},
): HelperTransport {
	const base = createSubprocessTransport(
		() => ["python3", "-u", HELPER_SESSION_SCRIPT],
		sandbox.helperEnv(),
	);
	return {
		async spawn(scope, helperPath): Promise<HelperProcessHandle> {
			hooks?.onSpawn?.();
			const handle = await base.spawn(scope, helperPath);
			if (hooks?.onFrame) {
				handle.onFrame(hooks.onFrame);
			}
			return handle;
		},
	};
}

function createJobCtx(jobId = "job_ipc_test") {
	const controller = new AbortController();
	let deferCancelCalls = 0;
	const phases: Array<{ phase: JobPhase; cancelMode?: CancelMode }> = [];
	const logs: Array<{ stream: "stdout" | "stderr" | "meta"; line: string }> =
		[];

	const ctx: JobExecutionContext = {
		jobId,
		signal: controller.signal,
		setProgress: () => {},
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
		get deferCancelCalls() {
			return deferCancelCalls;
		},
	};
}

function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

async function waitForCondition(
	predicate: () => boolean,
	timeoutMs = 3000,
	label = "condition",
): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(15);
	}
	throw new Error(`Timed out waiting for ${label} within ${timeoutMs}ms`);
}

describe("Live Bun <-> prune-helper-session NDJSON IPC", () => {
	let sandbox: TestSandbox;
	let bus: EngineEventBus;

	beforeEach(() => {
		sandbox = createTestSandbox("ipc");
		bus = new EngineEventBus();
	});

	afterEach(() => {
		sandbox.cleanup();
	});

	test("handles ready, ping, Python ValidationError, and clean shutdown", async () => {
		const observedFrames: Array<Record<string, unknown>> = [];
		const transport = createLiveTransport(sandbox, {
			onFrame: (frame) => observedFrames.push(frame),
		});
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const pingRes = await mgr.execute("session", { action: "ping" });
		expect(pingRes).toEqual({ pong: true });
		expect(mgr.getStatus().state).toBe("unlocked");
		expect(
			observedFrames.some(
				(f) => f.type === "ready" && f.protocol === 1 && f.mode === "session",
			),
		).toBe(true);

		await expect(
			mgr.execute("session", {
				action: "journal_vacuum",
				params: { retention: "0s; rm -rf /" },
			}),
		).rejects.toMatchObject({
			code: "ValidationError",
		});

		await expect(
			mgr.execute("session", { action: "fwupd_refresh" } as never),
		).rejects.toMatchObject({
			code: "ValidationError",
		});

		const locked = await mgr.lock({ force: true });
		expect(locked.state).toBe("locked");

		// Verify explicit shutdown frame response on raw transport handle
		const rawFrames: Array<Record<string, unknown>> = [];
		const exitState: { code: number | null } = { code: null };
		const handle = await createSubprocessTransport(
			() => ["python3", "-u", HELPER_SESSION_SCRIPT],
			sandbox.helperEnv(),
		).spawn("session", "/usr/lib/prune/prune-helper-session");
		handle.onFrame((f) => rawFrames.push(f));
		handle.onExit((code) => {
			exitState.code = code;
		});

		await waitForCondition(
			() => rawFrames.some((f) => f.type === "ready"),
			3000,
			"ready frame",
		);
		handle.sendLine(JSON.stringify({ id: "req_shut_1", action: "shutdown" }));
		await waitForCondition(() => exitState.code !== null, 3000, "helper exit");
		expect(exitState.code).toBe(0);
		expect(rawFrames).toContainEqual({
			type: "result",
			id: "req_shut_1",
			ok: true,
			data: { closing: true },
		});
		handle.close();
	});

	test("rejects oversize NDJSON frames on both Bun and Python sides without killing session", async () => {
		const mgr = new PrivilegeSessionManager(bus, createLiveTransport(sandbox));
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const hugePkgs = Array.from({ length: 4500 }, (_, i) => `pkg-${i}-abcdef`);
		await expect(
			mgr.execute("session", {
				action: "pkg_remove_orphans",
				params: { manager: "pacman", expected_packages: hugePkgs },
			}),
		).rejects.toMatchObject({ code: "ValidationError" });

		// Send >64 KB frame directly to live Python helper and verify ValidationError + survival
		const frames: Array<Record<string, unknown>> = [];
		const exitState: { code: number | null } = { code: null };
		const handle = await createSubprocessTransport(
			() => ["python3", "-u", HELPER_SESSION_SCRIPT],
			sandbox.helperEnv(),
		).spawn("session", "/usr/lib/prune/prune-helper-session");
		handle.onFrame((f) => frames.push(f));
		handle.onExit((code) => {
			exitState.code = code;
		});

		await waitForCondition(
			() => frames.some((f) => f.type === "ready"),
			3000,
			"ready frame",
		);
		const oversize = JSON.stringify({
			id: "req_big",
			action: "ping",
			params: { pad: "X".repeat(MAX_NDJSON_FRAME_BYTES + 256) },
		});
		handle.sendLine(oversize);

		await waitForCondition(
			() => frames.some((f) => f.type === "error" && f.id === "unknown"),
			3000,
			"oversize ValidationError frame",
		);
		expect(frames).toContainEqual({
			type: "error",
			id: "unknown",
			code: "ValidationError",
			message: "Frame exceeds 65536 byte limit",
		});

		// Session remains responsive after oversize rejection
		handle.sendLine(JSON.stringify({ id: "req_after", action: "ping" }));
		await waitForCondition(
			() => frames.some((f) => f.id === "req_after" && f.type === "result"),
			3000,
			"post-oversize ping",
		);
		handle.sendLine(JSON.stringify({ id: "req_shut", action: "shutdown" }));
		await waitForCondition(() => exitState.code !== null, 3000, "helper exit");
		expect(exitState.code).toBe(0);
		handle.close();
	});

	test("multiplexes >64KB stderr without deadlocking and completes cleanly", async () => {
		sandbox.writeShim(
			"journalctl",
			[
				"#!/usr/bin/env python3",
				"import sys",
				"sys.stderr.write(('E' * 128 + '\\n') * 700)",
				"sys.stderr.flush()",
				"sys.stdout.write('vacuum complete\\n')",
				"sys.stdout.flush()",
			].join("\n"),
		);

		const mgr = new PrivilegeSessionManager(bus, createLiveTransport(sandbox));
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		let stderrCount = 0;
		const stdoutLines: string[] = [];
		const res = await mgr.execute("session", {
			action: "journal_vacuum",
			params: { retention: "7d" },
			onLog: (stream, line) => {
				if (stream === "stderr") stderrCount += 1;
				if (stream === "stdout") stdoutLines.push(line);
			},
		});

		expect(res.exitCode).toBe(0);
		expect(res.stdoutLines).toBe(1);
		expect(stderrCount).toBe(700);
		expect(stdoutLines).toEqual(["vacuum complete"]);
	});

	test("live cancel kills active child process group (pgid) and returns Cancelled", async () => {
		const pidFile = sandbox.resolve("pids.json");
		sandbox.writeShim(
			"journalctl",
			[
				"#!/usr/bin/env python3",
				"import json, os, subprocess, sys, time",
				"child = subprocess.Popen(['sleep', '30'])",
				`with open(${JSON.stringify(pidFile)}, 'w', encoding='utf-8') as fh:`,
				"    json.dump({'parent': os.getpid(), 'child': child.pid}, fh)",
				"print('STARTED', flush=True)",
				"time.sleep(30)",
			].join("\n"),
		);

		const mgr = new PrivilegeSessionManager(bus, createLiveTransport(sandbox));
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const job = createJobCtx("job_live_cancel");
		let started = false;
		const execPromise = mgr.executeForJob("session", job.ctx, {
			action: "journal_vacuum",
			params: { retention: "7d" },
			onLog: (_stream, line) => {
				if (line === "STARTED") started = true;
			},
		});

		await waitForCondition(() => started, 3000, "shimmed journalctl start");
		const pids = JSON.parse(readFileSync(pidFile, "utf8")) as {
			parent: number;
			child: number;
		};
		expect(isPidAlive(pids.parent)).toBe(true);
		expect(isPidAlive(pids.child)).toBe(true);

		job.controller.abort();
		await expect(execPromise).rejects.toMatchObject({ code: "Cancelled" });

		await waitForCondition(
			() => !isPidAlive(pids.parent) && !isPidAlive(pids.child),
			2000,
			"process group termination",
		);
		expect(mgr.getStatus().state).toBe("locked");
	});

	test("handles commit-guarded CommitGuarded lock/cancel and raw Python cancel_deferred frames", async () => {
		const releaseFile = sandbox.resolve("release-commit");
		sandbox.writeShim(
			"pacman",
			[
				"#!/usr/bin/env python3",
				"import os, sys, time",
				"if sys.argv[1:] == ['-Qdtq']:",
				"    print('orphan-pkg')",
				"    raise SystemExit(0)",
				"print('COMMITTING', flush=True)",
				"deadline = time.monotonic() + 5.0",
				`while not os.path.exists(${JSON.stringify(releaseFile)}) and time.monotonic() < deadline:`,
				"    time.sleep(0.02)",
				"print('COMMIT_DONE', flush=True)",
			].join("\n"),
		);

		// 1. Verify raw Python helper emits cancel_deferred + CommitGuarded when cancel arrives mid-commit
		const rawFrames: Array<Record<string, unknown>> = [];
		const rawHandle = await createSubprocessTransport(
			() => ["python3", "-u", HELPER_SESSION_SCRIPT],
			sandbox.helperEnv(),
		).spawn("session", "/usr/lib/prune/prune-helper-session");
		rawHandle.onFrame((f) => rawFrames.push(f));
		await waitForCondition(
			() => rawFrames.some((f) => f.type === "ready"),
			3000,
			"raw ready",
		);

		rawHandle.sendLine(
			JSON.stringify({
				id: "req_guard_raw",
				action: "pkg_remove_orphans",
				params: { manager: "pacman", expected_packages: ["orphan-pkg"] },
			}),
		);
		await waitForCondition(
			() =>
				rawFrames.some(
					(f) =>
						f.type === "log" &&
						f.id === "req_guard_raw" &&
						f.line === "COMMITTING",
				),
			3000,
			"raw committing log",
		);

		rawHandle.sendLine(
			JSON.stringify({
				id: "req_cancel_raw",
				action: "cancel",
				target_id: "req_guard_raw",
			}),
		);
		await waitForCondition(
			() =>
				rawFrames.some(
					(f) => f.type === "cancel_deferred" && f.id === "req_guard_raw",
				) &&
				rawFrames.some(
					(f) =>
						f.type === "error" &&
						f.id === "req_cancel_raw" &&
						f.code === "CommitGuarded",
				),
			3000,
			"cancel_deferred and CommitGuarded",
		);

		sandbox.writeFile("release-commit", "go\n");
		await waitForCondition(
			() =>
				rawFrames.some(
					(f) =>
						f.type === "result" && f.id === "req_guard_raw" && f.ok === true,
				),
			3000,
			"raw guarded completion",
		);
		rawHandle.sendLine(
			JSON.stringify({ id: "req_shut_raw", action: "shutdown" }),
		);
		await Bun.sleep(30);
		rawHandle.close();

		// Remove release marker and verify PrivilegeSessionManager guard + deferCancel()
		if (existsSync(releaseFile)) rmSync(releaseFile);

		const mgr = new PrivilegeSessionManager(bus, createLiveTransport(sandbox));
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const job = createJobCtx("job_commit_guard");
		let committing = false;
		const runPromise = mgr.executeForJob("session", job.ctx, {
			action: "pkg_remove_orphans",
			params: { manager: "pacman", expected_packages: ["orphan-pkg"] },
			onLog: (_stream, line) => {
				if (line === "COMMITTING") committing = true;
			},
		});

		await waitForCondition(
			() => committing && Boolean(mgr.getStatus().commitGuardedActive),
			3000,
			"PrivilegeSessionManager commitGuardedActive",
		);
		await expect(mgr.lock({ force: false })).rejects.toMatchObject({
			code: "CommitGuarded",
		});

		job.controller.abort();
		expect(job.deferCancelCalls).toBe(1);

		sandbox.writeFile("release-commit", "go\n");
		const res = await runPromise;
		expect(res.exitCode).toBe(0);
		expect(mgr.getStatus().state).toBe("locked");
	});

	test("runJobTask reuses a single live Python helper spawn across multiple steps", async () => {
		sandbox.writeShim("journalctl", "#!/bin/sh\necho 'vacuumed'\n");

		let spawnCount = 0;
		const transport = createLiveTransport(sandbox, {
			onSpawn: () => {
				spawnCount += 1;
			},
		});
		const mgr = new PrivilegeSessionManager(bus, transport);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const job = createJobCtx("job_single_spawn");
		const results = await mgr.runJobTask("session", job.ctx, async (priv) => {
			const p1 = await priv.execute({ action: "ping" });
			const vac = await priv.execute({
				action: "journal_vacuum",
				params: { retention: "7d" },
			});
			const p2 = await priv.execute({ action: "ping" });
			return { p1, vac, p2 };
		});

		expect(spawnCount).toBe(1);
		expect(results.p1).toEqual({ pong: true });
		expect(results.vac.exitCode).toBe(0);
		expect(results.p2).toEqual({ pong: true });
		expect(mgr.getStatus().state).toBe("locked");
	});
});

describe("createSubprocessTransport stdout/exit coordination", () => {
	let sandbox: TestSandbox;
	let bus: EngineEventBus;

	beforeEach(() => {
		sandbox = createTestSandbox("ipc");
		bus = new EngineEventBus();
	});

	afterEach(() => {
		sandbox.cleanup();
	});

	test("drains multi-chunk >256KB stdout burst before firing onExit", async () => {
		const logCount = 3500;
		const scriptPath = sandbox.writeFile(
			"burst_raw.py",
			[
				"import json, sys",
				"sys.stdout.write(json.dumps({'type': 'ready', 'protocol': 1, 'mode': 'session'}) + '\\n')",
				"sys.stdout.flush()",
				"req = json.loads(sys.stdin.readline())",
				"req_id = req['id']",
				"sys.stderr.close()",
				"pad = 'X' * 64",
				`for i in range(${logCount}):`,
				"    sys.stdout.write(json.dumps({'type': 'log', 'id': req_id, 'stream': 'stdout', 'line': f'{i}:{pad}'}) + '\\n')",
				"sys.stdout.write(json.dumps({'type': 'result', 'id': req_id, 'ok': True, 'data': {'exitCode': 0}}) + '\\n')",
				"sys.stdout.flush()",
				"sys.exit(0)",
			].join("\n"),
		);

		const handle = await createSubprocessTransport(
			() => ["python3", "-u", scriptPath],
			sandbox.helperEnv(),
		).spawn("session", "/usr/lib/prune/prune-helper-session");

		try {
			const frames: Array<Record<string, unknown>> = [];
			let exitCode: number | null = null;
			let framesAtExit: Array<Record<string, unknown>> = [];

			handle.onFrame((frame) => {
				frames.push(frame);
			});
			handle.onExit((code) => {
				exitCode = code;
				framesAtExit = [...frames];
			});

			await waitForCondition(
				() => frames.some((f) => f.type === "ready"),
				3000,
				"ready frame",
			);

			handle.sendLine(JSON.stringify({ id: "req_burst_1", action: "ping" }));
			await waitForCondition(() => exitCode !== null, 5000, "helper exit");

			expect<number | null>(exitCode).toBe(0);
			const logsAtExit = framesAtExit.filter(
				(f) => f.type === "log" && f.id === "req_burst_1",
			);
			expect(logsAtExit.length).toBe(logCount);
			expect(framesAtExit).toContainEqual({
				type: "result",
				id: "req_burst_1",
				ok: true,
				data: { exitCode: 0 },
			});
		} finally {
			handle.close();
		}
	});

	test("PrivilegeSessionManager settles emitted result or error frame on immediate sys.exit(143)", async () => {
		const logCount = 3500;
		const makeBurstScript = (mode: "result" | "error") =>
			[
				"import json, sys",
				"sys.stdout.write(json.dumps({'type': 'ready', 'protocol': 1, 'mode': 'session'}) + '\\n')",
				"sys.stdout.flush()",
				"req = json.loads(sys.stdin.readline())",
				"req_id = req['id']",
				"sys.stderr.close()",
				"pad = 'Y' * 64",
				`for i in range(${logCount}):`,
				"    sys.stdout.write(json.dumps({'type': 'log', 'id': req_id, 'stream': 'stdout', 'line': f'{i}:{pad}'}) + '\\n')",
				mode === "result"
					? "sys.stdout.write(json.dumps({'type': 'result', 'id': req_id, 'ok': True, 'data': {'exitCode': 0}}) + '\\n')"
					: "sys.stdout.write(json.dumps({'type': 'error', 'id': req_id, 'code': 'Cancelled', 'message': 'Stopped'}) + '\\n')",
				"sys.stdout.flush()",
				"sys.exit(143)",
			].join("\n");

		// Subcase A: result frame before immediate sys.exit(143)
		const resultScript = sandbox.writeFile(
			"burst_result_143.py",
			makeBurstScript("result"),
		);
		const mgrA = new PrivilegeSessionManager(
			bus,
			createSubprocessTransport(
				() => ["python3", "-u", resultScript],
				sandbox.helperEnv(),
			),
		);
		mgrA.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const resA = await mgrA.execute("session", {
			action: "journal_vacuum",
			params: { retention: "7d" },
		});
		expect(resA).toEqual({ exitCode: 0 } as never);
		await waitForCondition(
			() => mgrA.getStatus().state === "locked",
			3000,
			"mgrA locked after exit",
		);
		expect(mgrA.getStatus().state).toBe("locked");

		// Subcase B: error frame before immediate sys.exit(143)
		const errorScript = sandbox.writeFile(
			"burst_error_143.py",
			makeBurstScript("error"),
		);
		const mgrB = new PrivilegeSessionManager(
			bus,
			createSubprocessTransport(
				() => ["python3", "-u", errorScript],
				sandbox.helperEnv(),
			),
		);
		mgrB.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		await expect(
			mgrB.execute("session", {
				action: "journal_vacuum",
				params: { retention: "7d" },
			}),
		).rejects.toMatchObject({
			code: "Cancelled",
			message: "Stopped",
		});
		await waitForCondition(
			() => mgrB.getStatus().state === "locked",
			3000,
			"mgrB locked after exit",
		);
		expect(mgrB.getStatus().state).toBe("locked");
	});

	test("flushes final stdout frame without trailing newline on EOF", async () => {
		const scriptPath = sandbox.writeFile(
			"no_trailing_newline.py",
			[
				"import json, sys",
				"sys.stdout.write(json.dumps({'type': 'ready', 'protocol': 1, 'mode': 'session'}) + '\\n')",
				"sys.stdout.flush()",
				"req = json.loads(sys.stdin.readline())",
				"req_id = req['id']",
				"sys.stdout.write(json.dumps({'type': 'result', 'id': req_id, 'ok': True, 'data': {'pong': True}}))",
				"sys.stdout.flush()",
				"sys.exit(0)",
			].join("\n"),
		);

		const mgr = new PrivilegeSessionManager(
			bus,
			createSubprocessTransport(
				() => ["python3", "-u", scriptPath],
				sandbox.helperEnv(),
			),
		);
		mgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const res = await mgr.execute("session", { action: "ping" });
		expect(res).toEqual({ pong: true });
		await waitForCondition(
			() => mgr.getStatus().state === "locked",
			3000,
			"mgr locked after exit",
		);
		expect(mgr.getStatus().state).toBe("locked");
	});
});
