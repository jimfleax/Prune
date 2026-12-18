/**
 * @file full-exit.test.ts
 * @description Unit tests for `createFullExitHandler` single-flight shutdown, reopen-abort recovery, and exit latching.
 * @architecture Tests `src/bun/full-exit.ts` with `BackendRuntime` in an isolated `/tmp/prune-sandbox-full-exit-*` directory.
 * @agent_note Run via `bun run test`; verifies tray/lock cleanup order and commit-guarded shutdown deferral.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createFullExitHandler } from "#bun/full-exit.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import { BackendRuntime } from "#bun/runtime.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";

function createBaseCapabilities(): SystemCapabilities {
	return {
		distroId: "fedora",
		distroName: "Fedora",
		distroFamily: "fedora",
		packageManagers: ["dnf"],
		snapshotTools: [],
		isImmutableOs: false,
		hasSystemd: true,
		hasPolkitAgent: true,
		hasHelperInstalled: false,
		hasFwupd: false,
		hasPkexec: true,
		hasJournalctl: true,
		hasSensors: false,
		mounts: [],
		excludedMounts: [],
	};
}

function createMockRunner(): CommandRunner {
	return {
		hasBinary: () => false,
		run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
		stream: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
	};
}

describe("createFullExitHandler", () => {
	let sandboxDir: string;
	let origXdgDataHome: string | undefined;
	let runtime: BackendRuntime | null = null;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-full-exit-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		origXdgDataHome = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = join(sandboxDir, "xdg-data");
	});

	afterEach(async () => {
		if (runtime) {
			try {
				await runtime.shutdown();
			} catch {
				// Ignore if already closed during test
			}
			runtime = null;
		}
		if (origXdgDataHome === undefined) {
			delete process.env.XDG_DATA_HOME;
		} else {
			process.env.XDG_DATA_HOME = origXdgDataHome;
		}
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("deduplicates concurrent call during pending releaseLock after db.close()", async () => {
		const activeRuntime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner: createMockRunner(),
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});
		runtime = activeRuntime;

		let releaseLockGate!: () => void;
		const lockGate = new Promise<void>((resolve) => {
			releaseLockGate = resolve;
		});

		let syncTrayCalls = 0;
		let removeTrayCalls = 0;
		let releaseLockCalls = 0;
		const exitCodes: number[] = [];

		const performFullExit = createFullExitHandler({
			shutdown: (opts) => activeRuntime.shutdown(opts),
			syncTray: () => {
				syncTrayCalls += 1;
				activeRuntime.db.getSettings();
			},
			removeTray: () => {
				removeTrayCalls += 1;
			},
			releaseLock: async () => {
				releaseLockCalls += 1;
				await lockGate;
			},
			exit: (code) => {
				exitCodes.push(code);
			},
			shouldAbortAfterCommit: () => false,
		});

		const p1 = performFullExit();
		// Wait until runtime.shutdown() has closed DB and releaseLock is pending
		await Bun.sleep(25);
		expect(releaseLockCalls).toBe(1);

		const p2 = performFullExit();
		expect(p2).toBe(p1);

		releaseLockGate();
		await Promise.all([p1, p2]);
		runtime = null;

		expect(syncTrayCalls).toBe(0);
		expect(removeTrayCalls).toBe(1);
		expect(releaseLockCalls).toBe(1);
		expect(exitCodes).toEqual([0]);
	});

	test("deduplicates concurrent calls during pre-close shutdown() gate", async () => {
		let releaseShutdown!: (closed: boolean) => void;
		const shutdownGate = new Promise<boolean>((resolve) => {
			releaseShutdown = resolve;
		});

		let shutdownCalls = 0;
		let syncTrayCalls = 0;
		let removeTrayCalls = 0;
		let releaseLockCalls = 0;
		const exitCodes: number[] = [];

		const performFullExit = createFullExitHandler({
			shutdown: () => {
				shutdownCalls += 1;
				return shutdownGate;
			},
			syncTray: () => {
				syncTrayCalls += 1;
			},
			removeTray: () => {
				removeTrayCalls += 1;
			},
			releaseLock: async () => {
				releaseLockCalls += 1;
			},
			exit: (code) => {
				exitCodes.push(code);
			},
			shouldAbortAfterCommit: () => false,
		});

		const p1 = performFullExit();
		const p2 = performFullExit();
		expect(p2).toBe(p1);
		expect(shutdownCalls).toBe(1);

		releaseShutdown(true);
		await Promise.all([p1, p2]);

		expect(syncTrayCalls).toBe(0);
		expect(removeTrayCalls).toBe(1);
		expect(releaseLockCalls).toBe(1);
		expect(exitCodes).toEqual([0]);
	});

	test("remains idempotent after full exit completes (latches closed = true)", async () => {
		let shutdownCalls = 0;
		let syncTrayCalls = 0;
		let removeTrayCalls = 0;
		let releaseLockCalls = 0;
		const exitCodes: number[] = [];

		const performFullExit = createFullExitHandler({
			shutdown: async () => {
				shutdownCalls += 1;
				return true;
			},
			syncTray: () => {
				syncTrayCalls += 1;
			},
			removeTray: () => {
				removeTrayCalls += 1;
			},
			releaseLock: async () => {
				releaseLockCalls += 1;
			},
			exit: (code) => {
				exitCodes.push(code);
			},
			shouldAbortAfterCommit: () => false,
		});

		await performFullExit();
		await performFullExit();

		expect(shutdownCalls).toBe(1);
		expect(syncTrayCalls).toBe(0);
		expect(removeTrayCalls).toBe(1);
		expect(releaseLockCalls).toBe(1);
		expect(exitCodes).toEqual([0]);
	});

	test("handles commit-guarded job, reopen-abort reset, and subsequent full exit", async () => {
		const activeRuntime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner: createMockRunner(),
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});
		runtime = activeRuntime;

		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});

		activeRuntime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await commitGate;
			},
		});
		await Bun.sleep(20);

		let abortAfterCommit = true;
		let syncTrayCalls = 0;
		let removeTrayCalls = 0;
		let releaseLockCalls = 0;
		const exitCodes: number[] = [];

		const performFullExit = createFullExitHandler({
			shutdown: (opts) => activeRuntime.shutdown(opts),
			syncTray: () => {
				syncTrayCalls += 1;
				// Verify DB is still open whenever syncTray runs
				expect(activeRuntime.db.getSettings().theme).toBe("dark");
			},
			removeTray: () => {
				removeTrayCalls += 1;
			},
			releaseLock: async () => {
				releaseLockCalls += 1;
			},
			exit: (code) => {
				exitCodes.push(code);
			},
			shouldAbortAfterCommit: () => abortAfterCommit,
		});

		const p1 = performFullExit();
		await Bun.sleep(20);
		// onCommitDeferred called syncTray once
		expect(syncTrayCalls).toBe(1);

		const p2 = performFullExit();
		expect(p2).toBe(p1);

		releaseCommit();
		await Promise.all([p1, p2]);

		// Reopen-abort cleared inFlightExit and ran syncTray with open DB
		expect(syncTrayCalls).toBe(2);
		expect(removeTrayCalls).toBe(0);
		expect(releaseLockCalls).toBe(0);
		expect(exitCodes).toEqual([]);

		// Subsequent full exit with shouldAbortAfterCommit = false completes cleanly
		abortAfterCommit = false;
		const p3 = performFullExit();
		expect(p3).not.toBe(p1);
		await p3;
		runtime = null;

		expect(syncTrayCalls).toBe(2);
		expect(removeTrayCalls).toBe(1);
		expect(releaseLockCalls).toBe(1);
		expect(exitCodes).toEqual([0]);
	});

	test("resets inFlightExit on pre-close shutdown() rejection so retry succeeds", async () => {
		let attempt = 0;
		let removeTrayCalls = 0;
		let releaseLockCalls = 0;
		const exitCodes: number[] = [];

		const performFullExit = createFullExitHandler({
			shutdown: async () => {
				attempt += 1;
				if (attempt === 1) {
					throw new Error("boom before close");
				}
				return true;
			},
			syncTray: () => {},
			removeTray: () => {
				removeTrayCalls += 1;
			},
			releaseLock: async () => {
				releaseLockCalls += 1;
			},
			exit: (code) => {
				exitCodes.push(code);
			},
			shouldAbortAfterCommit: () => false,
		});

		await expect(performFullExit()).rejects.toThrow("boom before close");
		expect(removeTrayCalls).toBe(0);
		expect(releaseLockCalls).toBe(0);
		expect(exitCodes).toEqual([]);

		await performFullExit();
		expect(attempt).toBe(2);
		expect(removeTrayCalls).toBe(1);
		expect(releaseLockCalls).toBe(1);
		expect(exitCodes).toEqual([0]);
	});
});
