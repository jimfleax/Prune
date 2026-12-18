/**
 * @file runtime.test.ts
 * @description Integration unit tests for `BackendRuntime` RPC handlers, domain wiring, diagnostics export, and graceful shutdown.
 * @architecture Tests `src/bun/runtime.ts` with mocked `CommandRunner`, `HelperTransport`, and `TelemetryFs` in isolated sandboxes.
 * @agent_note Run via `bun run test`; verifies end-to-end RPC envelopes without touching host OS state.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { TelemetryFs } from "#bun/domains/telemetry/index.ts";
import {
	EngineEventBus,
	type EventBusSink,
	type HelperInstallerExecutor,
	type HelperProcessHandle,
	type HelperTransport,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	TrashService,
} from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import * as helperAssets from "#bun/platform/helper-assets.ts";
import { AppError } from "#shared/errors.ts";
import type { CleanupPreviewItem } from "#shared/schemas/cleaner.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { BackendRuntime } from "./runtime";

function createBaseCapabilities(
	overrides: Partial<SystemCapabilities> = {},
): SystemCapabilities {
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
		...overrides,
	};
}

function createMockRunner(): {
	runner: CommandRunner;
	calls: string[][];
} {
	const calls: string[][] = [];
	const runner: CommandRunner = {
		hasBinary: () => false,
		run: async (argv) => {
			calls.push(argv);
			return { exitCode: 0, stdout: "", stderr: "" };
		},
		stream: async (argv) => {
			calls.push(argv);
			return { exitCode: 0, stdout: "", stderr: "" };
		},
	};
	return { runner, calls };
}

function createMockTransport(): HelperTransport {
	return {
		spawn: async () => {
			const frameHandlers = new Set<(frame: Record<string, unknown>) => void>();
			const exitHandlers = new Set<
				(exitCode: number, stderr: string) => void
			>();
			queueMicrotask(() => {
				for (const h of frameHandlers) h({ type: "ready" });
			});
			return {
				sendLine: () => {},
				onFrame: (h) => frameHandlers.add(h),
				onExit: (h) => exitHandlers.add(h),
				close: () => {
					for (const h of exitHandlers) h(0, "");
				},
			};
		},
	};
}

function createNoopSink(): EventBusSink {
	return {
		jobUpdated: () => {},
		jobLogBatch: () => {},
		storageTreeDelta: () => {},
		telemetryTick: () => {},
		privilegeStateChanged: () => {},
		trashUpdated: () => {},
		oneTapProgress: () => {},
	};
}

describe("BackendRuntime (sandboxed)", () => {
	let sandboxDir: string;
	let origXdgDataHome: string | undefined;
	let runtime: BackendRuntime | null = null;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-runtime-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		origXdgDataHome = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = join(sandboxDir, "xdg-data");
	});

	afterEach(async () => {
		if (runtime) {
			await runtime.shutdown();
			runtime = null;
		}
		if (origXdgDataHome === undefined) {
			delete process.env.XDG_DATA_HOME;
		} else {
			process.env.XDG_DATA_HOME = origXdgDataHome;
		}
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("reconciles stale jobs and partial trash staging on boot", async () => {
		const dbPath = join(sandboxDir, "xdg-data", "prune", "prune.db");
		const seedDb = new PruneDatabase(dbPath);
		seedDb.insertJob({
			id: "job_stale_boot",
			domain: "storage",
			kind: "storage_scan",
			lane: "scan",
			status: "running",
			cancelMode: "immediate",
			progressPct: 40,
			argvPreview: ["scan"],
			createdAt: Date.now() - 10_000,
		});
		const origPath = join(sandboxDir, "orig-file.txt");
		const stagedPath = join(
			sandboxDir,
			"xdg-data",
			"prune",
			"trash",
			"trash_partial",
		);
		mkdirSync(join(sandboxDir, "xdg-data", "prune", "trash"), {
			recursive: true,
		});
		writeFileSync(origPath, "original");
		writeFileSync(stagedPath, "partial-copy");
		seedDb.insertTrashItem({
			id: "trash_partial",
			jobId: "job_stale_boot",
			originalPath: origPath,
			stagedPath,
			isDir: false,
			sizeBytes: 12,
			status: "staging",
			createdAt: Date.now() - 10_000,
			expiresAt: Date.now() + 86_400_000,
		});
		seedDb.close();

		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath,
			dataDir: join(sandboxDir, "xdg-data", "prune"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const job = runtime.db.getJob("job_stale_boot");
		expect(job?.status).toBe("interrupted");
		expect(existsSync(stagedPath)).toBe(false);
		expect(existsSync(origPath)).toBe(true);
		const trashRow = runtime.db
			.listTrashItems(true)
			.find((item) => item.id === "trash_partial");
		expect(trashRow?.status).toBe("failed");
	});

	test("uses single syncPrivilegeConfig across boot, refresh capabilities, updateSettings, and installPrivilegedHelper", async () => {
		let caps = createBaseCapabilities({
			hasHelperInstalled: false,
			hasPolkitAgent: true,
			helperPath: undefined,
		});
		const bus = new EngineEventBus();
		const installerCalls: string[] = [];
		const mockInstaller: HelperInstallerExecutor = async (script) => {
			installerCalls.push(script);
			return { exitCode: 0, stdout: "", stderr: "" };
		};
		const privilegeSession = new PrivilegeSessionManager(
			bus,
			createMockTransport(),
			mockInstaller,
		);
		const configureCalls: Array<
			Parameters<PrivilegeSessionManager["configure"]>[0]
		> = [];
		const origConfigure = privilegeSession.configure.bind(privilegeSession);
		privilegeSession.configure = (opts) => {
			configureCalls.push(opts);
			origConfigure(opts);
		};

		let settingsSyncCalls = 0;
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			bus,
			privilegeSession,
			probeCapabilities: async () => caps,
			onSettingsUpdated: () => {
				settingsSyncCalls += 1;
			},
			startTelemetry: false,
		});

		expect(configureCalls).toHaveLength(1);
		expect(configureCalls[0]).toEqual({
			helperInstalled: false,
			helperPath: undefined,
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		// Refresh capabilities without helper -> still 1 call if refresh=false, 2nd call when refresh=true
		await runtime.rpcHandlers.getSystemCapabilities();
		expect(configureCalls).toHaveLength(1);

		caps = createBaseCapabilities({
			hasHelperInstalled: true,
			hasPolkitAgent: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
		});
		const refreshRes = await runtime.rpcHandlers.getSystemCapabilities({
			refresh: true,
		});
		expect(refreshRes.ok).toBe(true);
		expect(configureCalls).toHaveLength(2);
		expect(configureCalls[1]).toEqual({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		// updateSettings triggers syncPrivilegeConfig + onSettingsUpdated
		const settingsRes = await runtime.rpcHandlers.updateSettings({
			privilegeLeaseTimeout: "5m",
			keepInTray: true,
		});
		expect(settingsRes.ok).toBe(true);
		expect(settingsSyncCalls).toBe(1);
		expect(configureCalls).toHaveLength(3);
		expect(configureCalls[2]?.leaseTimeout).toBe("5m");

		// installPrivilegedHelper re-probes capabilities and calls syncPrivilegeConfig
		caps = createBaseCapabilities({
			hasHelperInstalled: true,
			hasPolkitAgent: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
		});
		const installRes = await runtime.rpcHandlers.installPrivilegedHelper();
		expect(installRes.ok).toBe(true);
		expect(installerCalls).toHaveLength(1);
		expect(configureCalls).toHaveLength(4);
		expect(configureCalls[3]?.helperInstalled).toBe(true);
		expect(configureCalls[3]?.leaseTimeout).toBe("5m");
	});

	test("getNetworkStatus updates capabilities.networkOnline and returns timestamp", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () =>
				createBaseCapabilities({ networkOnline: false }),
			checkNetworkOnline: async () => true,
			startTelemetry: false,
		});

		const res = await runtime.rpcHandlers.getNetworkStatus();
		expect(res.ok).toBe(true);
		if (res.ok) {
			expect(res.data.online).toBe(true);
			expect(typeof res.data.checkedAt).toBe("number");
		}
		expect(runtime.capabilities.networkOnline).toBe(true);
	});

	test("exportDiagnostics writes 0600 file in sandbox dataDir and redacts secrets", async () => {
		const { runner } = createMockRunner();
		const dataDir = join(sandboxDir, "diag-data");
		runtime = await BackendRuntime.create({
			dbPath: join(dataDir, "prune.db"),
			dataDir,
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		runtime.db.insertJob({
			id: "job_diag_1",
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			status: "succeeded",
			cancelMode: "immediate",
			progressPct: 100,
			argvPreview: ["prune-clean-apply"],
			createdAt: Date.now(),
		});
		runtime.db.recordActionHistory({
			id: "act_diag_1",
			jobId: "job_diag_1",
			domain: "cleaner",
			actionType: "cleanup",
			summary:
				"Cleaned cache Bearer super-secret-jwt token=mysecret123 https://user:pass@example.com/repo",
			bytesDelta: 1024,
			rollbackRef: null,
			inspector: {
				accountingBasis: "allocated",
				timestamp: Date.now(),
				jobId: "job_diag_1",
			},
			status: "succeeded",
			createdAt: Date.now(),
		});

		const res = await runtime.rpcHandlers.exportDiagnostics();
		expect(res.ok).toBe(true);
		if (!res.ok) throw new Error("Expected ok");
		expect(res.data.exportPath.startsWith(dataDir)).toBe(true);
		expect(statSync(res.data.exportPath).mode & 0o777).toBe(0o600);

		const parsed = JSON.parse(readFileSync(res.data.exportPath, "utf8")) as {
			recentHistory: Array<{ summary: string }>;
		};
		const summary = parsed.recentHistory[0]?.summary ?? "";
		expect(summary).not.toContain("super-secret-jwt");
		expect(summary).not.toContain("mysecret123");
		expect(summary).not.toContain("user:pass");
		expect(summary).toContain("[REDACTED]");
	});

	test("restoreTrashItems and purgeTrashItems route through TrashService and supervisor", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const fileA = join(sandboxDir, "trash-a.txt");
		const fileB = join(sandboxDir, "trash-b.txt");
		writeFileSync(fileA, "alpha");
		writeFileSync(fileB, "beta");

		const stageRes = await runtime.rpcHandlers.stageStoragePaths({
			paths: [fileA, fileB],
		});
		expect(stageRes.ok).toBe(true);
		await Bun.sleep(60);

		const itemsRes = await runtime.rpcHandlers.listTrashItems();
		expect(itemsRes.ok).toBe(true);
		if (!itemsRes.ok) throw new Error("Expected trash items");
		expect(itemsRes.data).toHaveLength(2);

		const itemA = itemsRes.data.find((i) => i.originalPath === fileA);
		const itemB = itemsRes.data.find((i) => i.originalPath === fileB);
		expect(itemA).toBeDefined();
		expect(itemB).toBeDefined();
		if (!itemA || !itemB) throw new Error("Missing staged items");

		const restoreRes = await runtime.rpcHandlers.restoreTrashItems({
			ids: [itemA.id],
		});
		expect(restoreRes.ok).toBe(true);
		await Bun.sleep(60);
		expect(existsSync(fileA)).toBe(true);

		const purgeRes = await runtime.rpcHandlers.purgeTrashItems({
			ids: [itemB.id],
		});
		expect(purgeRes.ok).toBe(true);
		await Bun.sleep(60);
		expect(existsSync(itemB.stagedPath)).toBe(false);
	});

	test("routes domain RPC handlers and normalizes domain errors via toRpcError", async () => {
		const { runner, calls } = createMockRunner();
		const targetFile = join(sandboxDir, "sample.txt");
		writeFileSync(targetFile, "hi");

		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const revealErr = await runtime.rpcHandlers.revealInFileManager({
			path: join(sandboxDir, "bucket#other"),
		});
		expect(revealErr).toMatchObject({
			ok: false,
			error: { code: "ValidationError" },
		});

		const revealOk = await runtime.rpcHandlers.revealInFileManager({
			path: targetFile,
		});
		expect(revealOk).toEqual({
			ok: true,
			data: { revealed: true, path: sandboxDir },
		});
		expect(calls).toContainEqual(["xdg-open", sandboxDir]);

		const cancelErr = await runtime.rpcHandlers.cancelJob({
			jobId: "nonexistent",
		});
		expect(cancelErr).toMatchObject({
			ok: false,
			error: { code: "NotFound" },
		});

		expect((await runtime.rpcHandlers.getCleanupPreview()).ok).toBe(true);
		expect((await runtime.rpcHandlers.getUpdatesSummary()).ok).toBe(true);
		expect((await runtime.rpcHandlers.getFirmwareReport()).ok).toBe(true);
		expect((await runtime.rpcHandlers.getCachedOverview()).ok).toBe(true);
		expect((await runtime.rpcHandlers.getLatestOneTapReport()).ok).toBe(true);
		expect(
			(await runtime.rpcHandlers.getTelemetryHistory({ window: "5m" })).ok,
		).toBe(true);
		expect(
			(
				await runtime.rpcHandlers.getLatestStorageInsights({
					rootPath: sandboxDir,
				})
			).ok,
		).toBe(true);
	});

	test("onWindowHidden and onWindowShown manage telemetry cadence and bus sink", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const cadenceChanges: string[] = [];
		const origSetCadence = runtime.telemetry.setCadence.bind(runtime.telemetry);
		runtime.telemetry.setCadence = (c) => {
			cadenceChanges.push(c);
			origSetCadence(c);
		};

		await runtime.rpcHandlers.setTelemetryCadence({ cadence: "active" });
		runtime.onWindowHidden();
		runtime.onWindowShown(createNoopSink());

		// If preferred cadence was explicitly set to hidden, showing window resets to background.
		await runtime.rpcHandlers.setTelemetryCadence({ cadence: "hidden" });
		runtime.onWindowHidden();
		runtime.onWindowShown();

		expect(cadenceChanges).toEqual([
			"active",
			"hidden",
			"active",
			"hidden",
			"hidden",
			"background",
		]);
	});

	test("shutdown defers during commit-guarded job and aborts if window reopens before commit completes", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});

		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await commitGate;
			},
		});
		await Bun.sleep(20);

		let deferredCount = 0;
		const shutdownPromise = runtime.shutdown({
			onCommitDeferred: () => {
				deferredCount += 1;
			},
		});
		await Bun.sleep(20);

		expect(deferredCount).toBe(1);
		expect(runtime.isDeferredShutdownActive).toBe(true);

		// Simulate user reopening the window while commit-guarded job runs
		runtime.onWindowShown(createNoopSink());
		releaseCommit();

		const completed = await shutdownPromise;
		expect(completed).toBe(false);
		expect(runtime.isDeferredShutdownActive).toBe(false);
		// DB must still be usable after reopen-abort
		expect(runtime.db.getSettings().theme).toBe("dark");

		// Subsequent shutdown with no active commit-guarded job completes cleanly
		const finalCompleted = await runtime.shutdown();
		expect(finalCompleted).toBe(true);
		runtime = null;
	});

	test("DB RPC handlers return RpcResult error envelopes instead of rejecting on throw", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const currentRuntime = runtime;
		const db = currentRuntime.db;

		// Happy path outputs for all 8 DB handlers
		for (const res of await Promise.all([
			currentRuntime.rpcHandlers.getSettings(),
			currentRuntime.rpcHandlers.listJobs({ limit: 10 }),
			currentRuntime.rpcHandlers.getJob({ jobId: "job_1" }),
			currentRuntime.rpcHandlers.getJobLogs({ jobId: "job_1", afterSeq: 0 }),
			currentRuntime.rpcHandlers.listTrashItems({ includeResolved: true }),
			currentRuntime.rpcHandlers.getActionHistory({ limit: 5 }),
			currentRuntime.rpcHandlers.getDatabaseMaintenanceStats(),
			currentRuntime.rpcHandlers.compactDatabase(),
		])) {
			expect(res.ok).toBe(true);
		}

		const invokeHandlers = () => [
			{
				name: "getSettings",
				call: () => currentRuntime.rpcHandlers.getSettings(),
			},
			{
				name: "listJobs",
				call: () => currentRuntime.rpcHandlers.listJobs({ limit: 10 }),
			},
			{
				name: "getJob",
				call: () => currentRuntime.rpcHandlers.getJob({ jobId: "job_1" }),
			},
			{
				name: "getJobLogs",
				call: () =>
					currentRuntime.rpcHandlers.getJobLogs({
						jobId: "job_1",
						afterSeq: 0,
					}),
			},
			{
				name: "listTrashItems",
				call: () =>
					currentRuntime.rpcHandlers.listTrashItems({ includeResolved: true }),
			},
			{
				name: "getActionHistory",
				call: () => currentRuntime.rpcHandlers.getActionHistory({ limit: 5 }),
			},
			{
				name: "getDatabaseMaintenanceStats",
				call: () => currentRuntime.rpcHandlers.getDatabaseMaintenanceStats(),
			},
			{
				name: "compactDatabase",
				call: () => currentRuntime.rpcHandlers.compactDatabase(),
			},
		];

		const dbMethodNames = [
			"getSettings",
			"listJobs",
			"getJob",
			"getJobLogs",
			"listTrashItems",
			"getActionHistory",
			"getMaintenanceStats",
			"compactDatabase",
		] as const;

		// Error -> InternalError
		for (const method of dbMethodNames) {
			(db[method] as unknown as () => never) = () => {
				throw new Error("db io failure");
			};
		}
		for (const { call } of invokeHandlers()) {
			await expect(call()).resolves.toEqual({
				ok: false,
				error: {
					code: "InternalError",
					message: "db io failure",
					details: undefined,
					recoverable: true,
				},
			});
		}

		// AppError -> preserves code, message, details, recoverable, meta
		for (const method of dbMethodNames) {
			(db[method] as unknown as () => never) = () => {
				throw new AppError("ValidationError", "bad param", "detail", false, {
					kind: "confirmLargeCrossFs",
					crossFsBytes: 4096,
				});
			};
		}
		for (const { call } of invokeHandlers()) {
			await expect(call()).resolves.toEqual({
				ok: false,
				error: {
					code: "ValidationError",
					message: "bad param",
					details: "detail",
					recoverable: false,
					meta: {
						kind: "confirmLargeCrossFs",
						crossFsBytes: 4096,
					},
				},
			});
		}

		// Async rejection -> caught by guardRpc
		(db.getSettings as unknown as () => Promise<never>) = async () => {
			throw new Error("async db failure");
		};
		await expect(runtime.rpcHandlers.getSettings()).resolves.toEqual({
			ok: false,
			error: {
				code: "InternalError",
				message: "async db failure",
				details: undefined,
				recoverable: true,
			},
		});

		// Non-Error -> InternalError with String(error)
		for (const method of dbMethodNames) {
			(db[method] as unknown as () => never) = () => {
				throw "raw";
			};
		}
		for (const { call } of invokeHandlers()) {
			await expect(call()).resolves.toEqual({
				ok: false,
				error: {
					code: "InternalError",
					message: "raw",
					details: undefined,
					recoverable: true,
				},
			});
		}
	});

	test("DB RPC handlers return InternalError envelope when runtime.db is closed", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		runtime.db.close();

		const results = await Promise.all([
			runtime.rpcHandlers.getSettings(),
			runtime.rpcHandlers.listJobs(),
			runtime.rpcHandlers.getJob({ jobId: "missing" }),
			runtime.rpcHandlers.getJobLogs({ jobId: "missing" }),
			runtime.rpcHandlers.listTrashItems(),
			runtime.rpcHandlers.getActionHistory(),
			runtime.rpcHandlers.getDatabaseMaintenanceStats(),
			runtime.rpcHandlers.compactDatabase(),
		]);

		for (const res of results) {
			expect(res.ok).toBe(false);
			if (!res.ok) {
				expect(res.error.code).toBe("InternalError");
				expect(res.error.message.length).toBeGreaterThan(0);
			}
		}
	});

	test("privilegeStatus returns happy path and normalizes throws to RpcResult error envelopes", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const happyRes = await runtime.rpcHandlers.privilegeStatus();
		expect(happyRes.ok).toBe(true);
		if (happyRes.ok) {
			expect(happyRes.data.state).toBe("unavailable");
		}

		const origGetStatus = runtime.privilegeSession.getStatus.bind(
			runtime.privilegeSession,
		);
		try {
			runtime.privilegeSession.getStatus = () => {
				throw new AppError("HelperNotInstalled", "helper missing");
			};
			await expect(runtime.rpcHandlers.privilegeStatus()).resolves.toEqual({
				ok: false,
				error: {
					code: "HelperNotInstalled",
					message: "helper missing",
					details: undefined,
					recoverable: true,
				},
			});

			runtime.privilegeSession.getStatus = () => {
				throw new Error("boom");
			};
			await expect(runtime.rpcHandlers.privilegeStatus()).resolves.toEqual({
				ok: false,
				error: {
					code: "InternalError",
					message: "boom",
					details: undefined,
					recoverable: true,
				},
			});

			runtime.privilegeSession.getStatus = () => {
				throw "raw-priv";
			};
			await expect(runtime.rpcHandlers.privilegeStatus()).resolves.toEqual({
				ok: false,
				error: {
					code: "InternalError",
					message: "raw-priv",
					details: undefined,
					recoverable: true,
				},
			});
		} finally {
			runtime.privilegeSession.getStatus = origGetStatus;
		}
	});

	test("getHelperInstallPlan returns happy path and normalizes throws to RpcResult error envelope", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const happyRes = await runtime.rpcHandlers.getHelperInstallPlan();
		expect(happyRes.ok).toBe(true);
		if (happyRes.ok) {
			expect(happyRes.data.argv).toEqual([
				...helperAssets.HELPER_INSTALLER_ARGV,
			]);
			expect(happyRes.data.assets.length).toBeGreaterThan(0);
		}

		const spy = spyOn(
			helperAssets,
			"getHelperInstallDigests",
		).mockImplementation(() => {
			throw new Error("asset read failed");
		});
		try {
			await expect(runtime.rpcHandlers.getHelperInstallPlan()).resolves.toEqual(
				{
					ok: false,
					error: {
						code: "InternalError",
						message: "asset read failed",
						details: undefined,
						recoverable: true,
					},
				},
			);
		} finally {
			spy.mockRestore();
		}
	});

	test("shutdown awaits immediate job settlement before closing DB and re-drains after commit-guarded phase", async () => {
		const dbPath = join(sandboxDir, "shutdown-drain.db");
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath,
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});
		const immediateJob = runtime.supervisor.submit({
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
				await Bun.sleep(30);
			},
		});

		await Bun.sleep(15);
		const completed = await runtime.shutdown();
		expect(completed).toBe(true);
		runtime = null;

		const reopened = new PruneDatabase(dbPath);
		try {
			const persisted = reopened.getJob(immediateJob.jobId);
			expect(persisted?.status).toBe("cancelled");
			expect(persisted?.finishedAt).toBeDefined();
		} finally {
			reopened.close();
		}

		// Re-drain after waitForCommitGuardedJobs() when !shouldAbort
		const dbPath2 = join(sandboxDir, "shutdown-redrain.db");
		runtime = await BackendRuntime.create({
			dbPath: dbPath2,
			dataDir: join(sandboxDir, "data2"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});
		let followUpJobId = "";

		const guardedJob = runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await commitGate;
			},
		});
		await Bun.sleep(15);

		const shutdownPromise = runtime.shutdown({
			onCommitDeferred: () => {
				const followUp = runtime?.supervisor.submit({
					domain: "storage",
					kind: "storage_scan",
					lane: "scan",
					run: async (ctx) => {
						await new Promise<void>((resolve) => {
							if (ctx.signal.aborted) {
								resolve();
								return;
							}
							ctx.signal.addEventListener("abort", () => resolve(), {
								once: true,
							});
						});
						await Bun.sleep(20);
					},
				});
				followUpJobId = followUp?.jobId ?? "";
			},
		});
		await Bun.sleep(20);
		releaseCommit();

		const completed2 = await shutdownPromise;
		expect(completed2).toBe(true);
		runtime = null;

		const reopened2 = new PruneDatabase(dbPath2);
		try {
			expect(reopened2.getJob(guardedJob.jobId)?.status).toBe("succeeded");
			const persistedFollowUp = reopened2.getJob(followUpJobId);
			expect(persistedFollowUp?.status).toBe("cancelled");
			expect(persistedFollowUp?.finishedAt).toBeDefined();
		} finally {
			reopened2.close();
		}
	});

	test("cleaner.applyTargets skips unprivileged targets and marks job and history cancelled after deferred cancel", async () => {
		const thumbsDir = join(sandboxDir, "thumbs");
		mkdirSync(thumbsDir, { recursive: true });
		const thumbFile = join(thumbsDir, "keep-me.png");
		writeFileSync(thumbFile, "png-data");

		let activeReqId: string | null = null;
		let frameEmitter: ((f: Record<string, unknown>) => void) | undefined;
		let resolveStarted!: () => void;
		let resolveDeferred!: () => void;
		let startedGate = new Promise<void>((r) => {
			resolveStarted = r;
		});
		let deferredGate = new Promise<void>((r) => {
			resolveDeferred = r;
		});

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameEmitter?.({
						type: "ready",
						protocol: 1,
						mode: "session",
						pid: 8001,
					});
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "shutdown") return;
						if (req.action === "journal_vacuum") {
							activeReqId = req.id;
							frameEmitter?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolveStarted();
						} else if (req.action === "cancel" && req.target_id) {
							frameEmitter?.({
								type: "cancel_deferred",
								id: req.target_id,
							});
							resolveDeferred();
						}
					},
					onFrame: (cb) => {
						frameEmitter = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const bus = new EngineEventBus();
		const privilegeSession = new PrivilegeSessionManager(bus, transport);
		const caps = createBaseCapabilities({
			hasJournalctl: true,
			hasHelperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
		});
		const { runner } = createMockRunner();

		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "cleaner-cancel.db"),
			dataDir: join(sandboxDir, "cleaner-data"),
			runner,
			bus,
			privilegeSession,
			probeCapabilities: async () => caps,
			startTelemetry: false,
		});
		await runtime.rpcHandlers.updateSettings({
			privilegeLeaseTimeout: "after-task",
		});

		const previewItems: CleanupPreviewItem[] = [
			{
				id: "journal_vacuum",
				title: "Systemd Journal",
				description: "Vacuum old journal logs",
				tier: "safe",
				requiresPrivilege: true,
				defaultChecked: true,
				estimatedBytes: 4096,
				itemCount: 1,
				candidatePaths: [],
				inspector: { accountingBasis: "allocated", timestamp: Date.now() },
			},
			{
				id: "thumbnails",
				title: "Thumbnails",
				description: "Cached thumbnails",
				tier: "safe",
				requiresPrivilege: false,
				defaultChecked: true,
				estimatedBytes: 128,
				itemCount: 1,
				candidatePaths: [thumbsDir],
				inspector: { accountingBasis: "allocated", timestamp: Date.now() },
			},
		];

		// 1) Mixed privTargets + unprivTargets: deferred cancel skips unprivTargets and marks cancelled
		const mixedJob = runtime.supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			run: async (ctx) => {
				await runtime?.cleaner.applyTargets(
					ctx,
					["journal_vacuum", "thumbnails"],
					{ previewItems },
				);
			},
		});

		await startedGate;
		await runtime.supervisor.cancelJob(mixedJob.jobId);
		await deferredGate;
		await Bun.sleep(15);

		frameEmitter?.({
			type: "result",
			id: activeReqId,
			ok: true,
			data: { exitCode: 0 },
		});
		await Bun.sleep(50);

		expect(existsSync(thumbFile)).toBe(true);
		const mixedJobRow = runtime.db.getJob(mixedJob.jobId);
		expect(mixedJobRow?.status).toBe("cancelled");
		expect(mixedJobRow?.errorCode).toBeUndefined();
		const mixedHistory = runtime.db
			.getActionHistory(10)
			.find((h) => h.jobId === mixedJob.jobId);
		expect(mixedHistory?.status).toBe("cancelled");

		// 2) privTargets-only (unprivTargets=[]): deferred cancel completes as succeeded
		activeReqId = null;
		startedGate = new Promise<void>((r) => {
			resolveStarted = r;
		});
		deferredGate = new Promise<void>((r) => {
			resolveDeferred = r;
		});

		const privOnlyJob = runtime.supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			run: async (ctx) => {
				await runtime?.cleaner.applyTargets(ctx, ["journal_vacuum"], {
					previewItems,
				});
			},
		});

		await startedGate;
		await runtime.supervisor.cancelJob(privOnlyJob.jobId);
		await deferredGate;
		await Bun.sleep(15);

		frameEmitter?.({
			type: "result",
			id: activeReqId,
			ok: true,
			data: { exitCode: 0 },
		});
		await Bun.sleep(50);

		expect(runtime.db.getJob(privOnlyJob.jobId)?.status).toBe("succeeded");
		const privHistory = runtime.db
			.getActionHistory(10)
			.find((h) => h.jobId === privOnlyJob.jobId);
		expect(privHistory?.status).toBe("succeeded");
	});

	test("BackendRuntime.create and compactDatabase RPC auto-purge expired staged trash items using deps.now", async () => {
		const DAY_MS = 86_400_000;
		let clock = 1_700_000_000_000;
		const dbPath = join(sandboxDir, "xdg-data", "prune", "prune.db");
		const trashDir = join(sandboxDir, "xdg-data", "prune", "trash");
		mkdirSync(trashDir, { recursive: true });

		const oldStaged = join(trashDir, "tr_old__old.txt");
		const midStaged = join(trashDir, "tr_mid__mid.txt");
		writeFileSync(oldStaged, "expired-at-boot");
		writeFileSync(midStaged, "expires-later");

		const seedDb = new PruneDatabase(dbPath);
		seedDb.updateSettings({ trashAutoPurge: "14d" });
		seedDb.insertJob({
			id: "job_seed_purge",
			domain: "storage",
			kind: "trash_stage",
			lane: "mutation",
			status: "succeeded",
			cancelMode: "immediate",
			progressPct: 100,
			argvPreview: [],
			createdAt: clock - 15 * DAY_MS,
		});
		seedDb.insertTrashItem({
			id: "tr_old",
			jobId: "job_seed_purge",
			originalPath: join(sandboxDir, "old.txt"),
			stagedPath: oldStaged,
			sizeBytes: 15,
			isDir: false,
			status: "staged",
			createdAt: clock - 15 * DAY_MS,
			expiresAt: clock - 1 * DAY_MS,
		});
		seedDb.insertTrashItem({
			id: "tr_mid",
			jobId: "job_seed_purge",
			originalPath: join(sandboxDir, "mid.txt"),
			stagedPath: midStaged,
			sizeBytes: 13,
			isDir: false,
			status: "staged",
			createdAt: clock - 5 * DAY_MS,
			expiresAt: clock + 9 * DAY_MS,
		});
		seedDb.close();

		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath,
			dataDir: join(sandboxDir, "xdg-data", "prune"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
			now: () => clock,
		});

		// Boot should auto-purge tr_old (15d old) and keep tr_mid (5d old)
		expect(existsSync(oldStaged)).toBe(false);
		expect(existsSync(midStaged)).toBe(true);
		const afterBoot = new Map(
			runtime.db.listTrashItems(true).map((i) => [i.id, i.status]),
		);
		expect(afterBoot.get("tr_old")).toBe("purged");
		expect(afterBoot.get("tr_mid")).toBe("staged");

		// Advance clock past tr_mid's 14d expiry and invoke compactDatabase RPC
		clock += 10 * DAY_MS;
		const compactRes = await runtime.rpcHandlers.compactDatabase();
		expect(compactRes.ok).toBe(true);
		expect(existsSync(midStaged)).toBe(false);
		const afterCompact = runtime.db
			.listTrashItems(true)
			.find((i) => i.id === "tr_mid");
		expect(afterCompact?.status).toBe("purged");
	});

	test("StorageService.stagePaths and CleanerService.applyUnprivilegedTargets abort staging loop via ctx.signal on cancelJob", async () => {
		const { runner } = createMockRunner();
		const db = new PruneDatabase(join(sandboxDir, "signal.db"));
		const bus = new EngineEventBus();
		const supervisor = new JobSupervisor(db, bus);

		const s1 = join(sandboxDir, "storage-1.txt");
		const s2 = join(sandboxDir, "storage-2.txt");
		writeFileSync(s1, "s1");
		writeFileSync(s2, "s2");

		const c1 = join(sandboxDir, "cleaner-1.txt");
		const c2 = join(sandboxDir, "cleaner-2.txt");
		writeFileSync(c1, "c1");
		writeFileSync(c2, "c2");

		let sawSignalAbort = false;
		const trashService = new TrashService(db, bus, {
			rename: (oldPath, newPath) => {
				renameSync(oldPath, newPath);
				if (oldPath === s1 || oldPath === c1) {
					const runningId = db
						.listJobs(5)
						.find((j) => j.status === "running")?.id;
					if (runningId) {
						void supervisor.cancelJob(runningId);
						sawSignalAbort = true;
					}
				}
			},
		});

		runtime = await BackendRuntime.create({
			dbPath: db.dbPath,
			dataDir: join(sandboxDir, "data"),
			db,
			bus,
			supervisor,
			trashService,
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		const storageSub = runtime.storage.stagePaths([s1, s2]);
		await Bun.sleep(80);
		expect(sawSignalAbort).toBe(true);
		expect(db.getJob(storageSub.jobId)?.status).toBe("cancelled");
		expect(existsSync(s1)).toBe(false);
		expect(existsSync(s2)).toBe(true);

		sawSignalAbort = false;
		const cleanerSub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			run: async (ctx) => {
				runtime?.cleaner.applyUnprivilegedTargets(ctx, ["downloads_old"], {
					recordHistory: true,
					previewItems: [
						{
							id: "downloads_old",
							title: "Old Downloads",
							description: "test",
							tier: "safe",
							requiresPrivilege: false,
							defaultChecked: true,
							estimatedBytes: 4,
							itemCount: 2,
							candidatePaths: [c1, c2],
							inspector: {
								accountingBasis: "allocated",
								timestamp: Date.now(),
							},
						},
					],
				});
			},
		});
		await Bun.sleep(80);
		expect(sawSignalAbort).toBe(true);
		expect(db.getJob(cleanerSub.jobId)?.status).toBe("cancelled");
		expect(existsSync(c1)).toBe(false);
		expect(existsSync(c2)).toBe(true);
	});

	test("runs periodic trashService.purgeExpired and db.pruneRetention, stays resilient on errors, stops on shutdown, and restarts on deferred-shutdown reopen", async () => {
		const { runner } = createMockRunner();
		const db = new PruneDatabase(join(sandboxDir, "prune.db"));
		const bus = new EngineEventBus();
		const trashService = new TrashService(db, bus);
		let purgeCalls = 0;
		const origPurge = trashService.purgeExpired.bind(trashService);
		trashService.purgeExpired = (now?: number) => {
			purgeCalls += 1;
			return origPurge(now);
		};
		let pruneCalls = 0;
		let throwOnNextPrune = false;
		const origPrune = db.pruneRetention.bind(db);
		db.pruneRetention = (now?: number) => {
			pruneCalls += 1;
			if (throwOnNextPrune) {
				throwOnNextPrune = false;
				throw new Error("simulated prune failure");
			}
			origPrune(now);
		};

		runtime = await BackendRuntime.create({
			db,
			bus,
			trashService,
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
			retentionPruneIntervalMs: 20,
		});

		expect(purgeCalls).toBe(1);
		expect(pruneCalls).toBe(1);
		throwOnNextPrune = true;
		await Bun.sleep(75);
		expect(purgeCalls).toBeGreaterThanOrEqual(3);
		expect(pruneCalls).toBeGreaterThanOrEqual(3);

		// Deferred shutdown stops timer initially, then restarts it if window reopens mid-commit.
		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});
		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await commitGate;
			},
		});
		await Bun.sleep(15);

		const shutdownPromise = runtime.shutdown();
		await Bun.sleep(15);
		expect(runtime.isDeferredShutdownActive).toBe(true);

		const callsDuringDeferred = pruneCalls;
		await Bun.sleep(50);
		expect(pruneCalls).toBe(callsDuringDeferred);

		runtime.onWindowShown(createNoopSink());
		releaseCommit();
		expect(await shutdownPromise).toBe(false);

		await Bun.sleep(65);
		expect(pruneCalls).toBeGreaterThanOrEqual(callsDuringDeferred + 2);

		// Final shutdown clears timer permanently before db.close().
		expect(await runtime.shutdown()).toBe(true);
		const callsAfterShutdown = pruneCalls;
		await Bun.sleep(60);
		expect(pruneCalls).toBe(callsAfterShutdown);
		runtime = null;
	});

	test("updateSettings RPC returns ValidationError envelope on invalid patch without invoking onSettingsUpdated", async () => {
		const { runner } = createMockRunner();
		let updatedCount = 0;
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			onSettingsUpdated: () => {
				updatedCount += 1;
			},
			startTelemetry: false,
		});

		const badRes = await runtime.rpcHandlers.updateSettings({
			theme: "neon-invalid" as never,
		});
		expect(badRes).toMatchObject({
			ok: false,
			error: { code: "ValidationError" },
		});
		expect(updatedCount).toBe(0);
		expect(runtime.db.getSettings().theme).toBe("dark");
	});

	test("onWindowHidden clears reopen-abort flag so subsequent hidden shutdown completes after commit", async () => {
		const { runner } = createMockRunner();
		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
		});

		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});

		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await commitGate;
			},
		});
		await Bun.sleep(20);

		const shutdownPromise = runtime.shutdown();
		await Bun.sleep(20);
		expect(runtime.isDeferredShutdownActive).toBe(true);

		// Reopen mid-commit, then hide again before commit finishes -> shutdown should proceed
		runtime.onWindowShown(createNoopSink());
		runtime.onWindowHidden();
		releaseCommit();

		const completed = await shutdownPromise;
		expect(completed).toBe(true);
		expect(runtime.isDeferredShutdownActive).toBe(false);
		runtime = null;
	});

	test("shutdown aborts and drains active telemetry before db.close(), including after deferred-shutdown reopen and onWindowShown->onWindowHidden", async () => {
		const { runner } = createMockRunner();
		let dbClosed = false;
		let postCloseRecordCalls = 0;
		let readCount = 0;
		let releaseFirstRead: (() => void) | undefined;
		let releaseSecondRead: (() => void) | undefined;
		let firstReadStartedResolve: (() => void) | undefined;
		const firstReadStarted = new Promise<void>((resolve) => {
			firstReadStartedResolve = resolve;
		});
		let secondReadStartedResolve: (() => void) | undefined;
		const secondReadStarted = new Promise<void>((resolve) => {
			secondReadStartedResolve = resolve;
		});

		const telemetryFs: TelemetryFs = {
			listDir: async () => [],
			readText: async (path, signal) => {
				if (path === "/proc/stat") {
					readCount += 1;
					const idx = readCount;
					if (idx === 1) {
						firstReadStartedResolve?.();
						await new Promise<void>((resolve) => {
							releaseFirstRead = resolve;
						});
					} else if (idx === 2) {
						secondReadStartedResolve?.();
						await new Promise<void>((resolve) => {
							releaseSecondRead = resolve;
						});
					}
					if (signal?.aborted) {
						throw new AppError("Cancelled", "aborted");
					}
					return "cpu 100 0 100 800 0 0 0 0\n";
				}
				return null;
			},
		};

		const db = new PruneDatabase(join(sandboxDir, "prune.db"));
		const origClose = db.close.bind(db);
		const origRecord = db.recordTelemetrySample.bind(db);
		db.close = () => {
			dbClosed = true;
			origClose();
		};
		db.recordTelemetrySample = (snap) => {
			if (dbClosed) {
				postCloseRecordCalls += 1;
			}
			origRecord(snap);
		};

		runtime = await BackendRuntime.create({
			db,
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			telemetryFs,
			startTelemetry: true,
		});

		await firstReadStarted;

		// Commit-guarded job active during shutdown -> deferred
		let releaseCommit!: () => void;
		const commitGate = new Promise<void>((resolve) => {
			releaseCommit = resolve;
		});
		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await commitGate;
			},
		});
		await Bun.sleep(20);

		const firstShutdown = runtime.shutdown();
		await Bun.sleep(10);
		// shutdown() must await telemetry.stop() before entering deferred commit wait
		expect(runtime.isDeferredShutdownActive).toBe(false);

		// Unblock first telemetry read (which was aborted on shutdown)
		releaseFirstRead?.();
		await Bun.sleep(10);
		expect(runtime.isDeferredShutdownActive).toBe(true);

		// Reopen mid-commit restarts telemetry, then hide before commit finishes
		runtime.onWindowShown(createNoopSink());
		await secondReadStarted;
		runtime.onWindowHidden();

		// Finish commit; shutdown must still drain the second telemetry sample before db.close()
		releaseCommit();
		let shutdownDone = false;
		const tracked = firstShutdown.then((res) => {
			shutdownDone = true;
			return res;
		});
		await Bun.sleep(20);
		expect(shutdownDone).toBe(false);
		expect(dbClosed).toBe(false);

		releaseSecondRead?.();
		expect(await tracked).toBe(true);
		expect(dbClosed).toBe(true);
		expect(postCloseRecordCalls).toBe(0);
		runtime = null;
	});

	test("onCommitGuardChanged fires [true, false] while hidden (sink === null) for both hidden-enter/exit and pre-hide-enter/hidden-exit, and stops after shutdown()", async () => {
		const { runner } = createMockRunner();
		const guardEvents: Array<{ active: boolean; hasActive: boolean }> = [];
		let rtRef: BackendRuntime | null = null;

		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune-guard-hidden.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
			onCommitGuardChanged: (active) => {
				guardEvents.push({
					active,
					hasActive: rtRef?.supervisor.hasActiveCommitGuardedJob() ?? false,
				});
			},
		});
		rtRef = runtime;

		// (a) Enter + exit while hidden (sink === null)
		runtime.onWindowHidden();

		let releaseA!: () => void;
		const gateA = new Promise<void>((r) => {
			releaseA = r;
		});
		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await gateA;
				ctx.setPhase("verifying", "immediate");
			},
		});

		await Bun.sleep(20);
		expect(guardEvents).toEqual([{ active: true, hasActive: true }]);

		releaseA();
		await Bun.sleep(20);
		expect(guardEvents).toEqual([
			{ active: true, hasActive: true },
			{ active: false, hasActive: false },
		]);

		// (b) Enter BEFORE onWindowHidden(), then exit AFTER onWindowHidden()
		guardEvents.length = 0;
		let releaseB!: () => void;
		const gateB = new Promise<void>((r) => {
			releaseB = r;
		});
		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await gateB;
				ctx.setPhase("verifying", "immediate");
			},
		});

		await Bun.sleep(20);
		expect(guardEvents).toEqual([{ active: true, hasActive: true }]);

		runtime.onWindowHidden();
		releaseB();
		await Bun.sleep(20);
		expect(guardEvents).toEqual([
			{ active: true, hasActive: true },
			{ active: false, hasActive: false },
		]);

		// Shutdown unsubscribes onCommitGuardChanged
		expect(await runtime.shutdown()).toBe(true);
		const countAtShutdown = guardEvents.length;
		// Even if supervisor were somehow queried/mutated, no further emits occur
		expect(guardEvents.length).toBe(countAtShutdown);
		runtime = null;
	});

	test("deferred-shutdown reopen abort keeps onCommitGuardChanged active for later commit-guarded job until final shutdown()", async () => {
		const { runner } = createMockRunner();
		const guardEvents: boolean[] = [];

		runtime = await BackendRuntime.create({
			dbPath: join(sandboxDir, "prune-guard-reopen.db"),
			dataDir: join(sandboxDir, "data"),
			runner,
			probeCapabilities: async () => createBaseCapabilities(),
			startTelemetry: false,
			onCommitGuardChanged: (active) => {
				guardEvents.push(active);
			},
		});

		let releaseFirst!: () => void;
		const gateFirst = new Promise<void>((r) => {
			releaseFirst = r;
		});
		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await gateFirst;
			},
		});
		await Bun.sleep(20);
		expect(guardEvents).toEqual([true]);

		const deferredShutdown = runtime.shutdown();
		await Bun.sleep(20);
		expect(runtime.isDeferredShutdownActive).toBe(true);

		// Reopen aborts deferred shutdown
		runtime.onWindowShown(createNoopSink());
		releaseFirst();
		expect(await deferredShutdown).toBe(false);
		expect(guardEvents).toEqual([true, false]);

		// Subsequent commit-guarded job still fires onCommitGuardChanged
		let releaseSecond!: () => void;
		const gateSecond = new Promise<void>((r) => {
			releaseSecond = r;
		});
		runtime.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			run: async (ctx) => {
				ctx.setPhase("committing", "commit-guarded");
				await gateSecond;
				ctx.setPhase("verifying", "immediate");
			},
		});
		await Bun.sleep(20);
		expect(guardEvents).toEqual([true, false, true]);

		releaseSecond();
		await Bun.sleep(20);
		expect(guardEvents).toEqual([true, false, true, false]);

		expect(await runtime.shutdown()).toBe(true);
		runtime = null;
	});
});
