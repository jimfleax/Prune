/**
 * @file overview.test.ts
 * @description Unit tests for `OverviewService` Smart Scan, One-Tap Optimize orchestration, and partial-failure handling.
 * @architecture Colocated domain test suite exercising `OverviewService` with mocked sibling ports, `PruneDatabase`, and `PrivilegeSessionManager`.
 * @agent_note Use `OverviewServiceDeps` port mocks to test orchestration logic without invoking real OS commands.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { createCleanerSlice } from "#bun/domains/cleaner/index.ts";
import {
	type OneTapUpdateEligibility,
	UpdatesService,
} from "#bun/domains/updates/index.ts";
import {
	EngineEventBus,
	type HelperProcessHandle,
	type HelperTransport,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	TrashService,
} from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import { AppError } from "#shared/errors.ts";
import type {
	CleanupPreviewItem,
	CleanupTargetId,
} from "#shared/schemas/cleaner.ts";
import type { OneTapOptimizeReport } from "#shared/schemas/overview.ts";
import type { JobRecord, SystemCapabilities } from "#shared/schemas/system.ts";
import type { UpdateSummary } from "#shared/schemas/updates.ts";
import {
	createOverviewSlice,
	type OverviewCleanerPort,
	type OverviewEnvironment,
	type OverviewFirmwarePort,
	type OverviewService,
	type OverviewStoragePort,
	type OverviewTelemetryPort,
	type OverviewUpdatesPort,
} from "./index";

const GB = 1024 * 1024 * 1024;

function createCaps(
	overrides: Partial<SystemCapabilities> = {},
): SystemCapabilities {
	return {
		distroId: "fedora",
		distroName: "Fedora 44",
		distroFamily: "fedora",
		packageManagers: ["dnf", "flatpak"],
		snapshotTools: [],
		isImmutableOs: false,
		hasSystemd: false,
		hasPolkitAgent: true,
		hasHelperInstalled: true,
		helperPath: "/usr/lib/prune/prune-helper-session",
		hasFwupd: false,
		hasPkexec: true,
		hasJournalctl: false,
		hasSensors: false,
		mounts: [],
		excludedMounts: [],
		networkOnline: true,
		...overrides,
	};
}

function makeUpdateSummary(
	overrides: Partial<UpdateSummary> = {},
): UpdateSummary {
	return {
		items: [],
		previewDigestBySource: {},
		orphanCount: 0,
		lastCheckedAt: 1000,
		isOfflineFallback: false,
		rebootRequired: false,
		snapshotConfigured: false,
		batteryLow: false,
		inspector: {
			argv: [],
			accountingBasis: "repo-reported",
			timestamp: 1000,
		},
		...overrides,
	};
}

function makePreviewItem(
	id: CleanupTargetId,
	estimatedBytes: number,
	requiresPrivilege: boolean,
): CleanupPreviewItem {
	return {
		id,
		title: id,
		description: id,
		tier: "safe",
		defaultChecked: true,
		requiresPrivilege,
		estimatedBytes,
		itemCount: estimatedBytes > 0 ? 1 : 0,
		inspector: {
			paths: [],
			accountingBasis: "allocated",
			timestamp: 1000,
		},
	};
}

function safeTargetsFromItems(items: CleanupPreviewItem[] = []): {
	privilegedIds: CleanupTargetId[];
	unprivilegedIds: CleanupTargetId[];
} {
	return {
		privilegedIds: items.filter((i) => i.requiresPrivilege).map((i) => i.id),
		unprivilegedIds: items.filter((i) => !i.requiresPrivilege).map((i) => i.id),
	};
}

function createStubPorts(
	overrides: {
		storage?: Partial<OverviewStoragePort>;
		cleaner?: Partial<OverviewCleanerPort>;
		telemetry?: Partial<OverviewTelemetryPort>;
		updates?: Partial<OverviewUpdatesPort>;
		firmware?: Partial<OverviewFirmwarePort>;
	} = {},
): {
	storage: OverviewStoragePort;
	cleaner: OverviewCleanerPort;
	telemetry: OverviewTelemetryPort;
	updates: OverviewUpdatesPort;
	firmware: OverviewFirmwarePort;
} {
	const emptyEligibility: OneTapUpdateEligibility = {
		native: { eligible: false, count: 0 },
		flatpak: { eligible: false, count: 0 },
	};
	return {
		storage: {
			getLatestInsights: () => null,
			...overrides.storage,
		},
		cleaner: {
			runPreviewNow: async () => ({ items: [] }),
			getOneTapSafeTargets: () => ({ privilegedIds: [], unprivilegedIds: [] }),
			applyPrivilegedTargetsWithSession: async () => ({
				applied: [],
				freedBytes: 0,
				errors: [],
			}),
			applyUnprivilegedTargets: () => ({ applied: [], freedBytes: 0 }),
			...overrides.cleaner,
		},
		telemetry: {
			getLatestSnapshot: async () => ({ failedUnits: [] }),
			...overrides.telemetry,
		},
		updates: {
			probeSummary: async () => makeUpdateSummary(),
			evaluateOneTapEligibility: () => emptyEligibility,
			applyWithPrivilegedSession: async (_ctx, _priv, opts) => ({
				upgradedCount: opts.expectedCount ?? 1,
			}),
			...overrides.updates,
		},
		firmware: {
			getCachedReport: () => null,
			probeReportNow: async () => ({ firmwareUpdates: [] }),
			...overrides.firmware,
		},
	};
}

async function waitForJobTerminal(
	db: PruneDatabase,
	jobId: string,
	timeoutMs = 2000,
): Promise<JobRecord> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const rec = db.getJob(jobId);
		if (
			rec &&
			(rec.status === "succeeded" ||
				rec.status === "failed" ||
				rec.status === "cancelled")
		) {
			return rec;
		}
		await Bun.sleep(5);
	}
	throw new Error(`Timed out waiting for job ${jobId}`);
}

function createRecordingTransport(
	onAction: (
		action: string,
		params: Record<string, unknown>,
	) =>
		| { ok: true; data?: Record<string, unknown> }
		| { ok: false; code: string; message: string },
): { transport: HelperTransport; spawnCount: () => number } {
	let spawns = 0;
	const transport: HelperTransport = {
		async spawn(): Promise<HelperProcessHandle> {
			spawns += 1;
			let frameCb: ((f: Record<string, unknown>) => void) | undefined;
			setTimeout(() => {
				frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 901 });
			}, 2);
			return {
				sendLine: (line) => {
					const req = JSON.parse(line) as {
						id: string;
						action: string;
						params?: Record<string, unknown>;
					};
					if (req.action === "shutdown") return;
					setTimeout(() => {
						const outcome = onAction(req.action, req.params ?? {});
						if (outcome.ok) {
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: outcome.data ?? {},
							});
						} else {
							frameCb?.({
								type: "error",
								id: req.id,
								code: outcome.code,
								message: outcome.message,
							});
						}
					}, 2);
				},
				onFrame: (cb) => {
					frameCb = cb;
				},
				onExit: () => {},
				close: () => {},
			};
		},
	};
	return { transport, spawnCount: () => spawns };
}

describe("OverviewService", () => {
	let sandboxDir: string;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;

	function buildUnitOverview(opts: {
		caps?: SystemCapabilities;
		transport?: HelperTransport;
		env?: OverviewEnvironment;
		ports?: Parameters<typeof createStubPorts>[0];
	}): {
		overview: OverviewService;
		priv: PrivilegeSessionManager;
	} {
		const caps = opts.caps ?? createCaps();
		const priv = new PrivilegeSessionManager(bus, opts.transport);
		priv.configure({
			helperInstalled: caps.hasHelperInstalled,
			helperPath: caps.helperPath,
			polkitAgentDetected: caps.hasPolkitAgent,
			leaseTimeout: db.getSettings().privilegeLeaseTimeout,
		});
		const ports = createStubPorts(opts.ports);
		const overview = createOverviewSlice({
			supervisor,
			db,
			bus,
			privilegeSession: priv,
			...ports,
			env: {
				homeDir: join(sandboxDir, "home"),
				measureDiskSpace: () => ({ freeBytes: 50 * GB, totalBytes: 100 * GB }),
				checkNetworkOnline: async () => true,
				...opts.env,
			},
		});
		return { overview, priv };
	}

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-overview-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		mkdirSync(join(sandboxDir, "home"), { recursive: true });
		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
	});

	afterEach(() => {
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	describe("getCachedOverview & startSmartScan health classification", () => {
		test("returns null before any scan and persists Healthy summary", async () => {
			const caps = createCaps({ snapshotTools: ["snapper"] });
			const { overview } = buildUnitOverview({ caps });

			expect(overview.getCachedOverview()).toBeNull();

			const job = overview.startSmartScan(caps);
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");

			const cached = overview.getCachedOverview();
			expect(cached).not.toBeNull();
			expect(cached?.status).toBe("Healthy");
			expect(cached?.snapshotConfigured).toBe(true);
			expect(cached?.diskFreeBytes).toBe(50 * GB);
			expect(cached?.diskTotalBytes).toBe(100 * GB);
		});

		test("startSmartScan emits progressive jobUpdated milestones as probes complete", async () => {
			const caps = createCaps();
			const { overview } = buildUnitOverview({ caps });
			const pcts: number[] = [];
			bus.attachSink({
				jobUpdated: (job) => {
					if (job.kind === "smart_scan") {
						pcts.push(job.progressPct);
					}
				},
				jobLogBatch: () => {},
				storageTreeDelta: () => {},
				telemetryTick: () => {},
				privilegeStateChanged: () => {},
				trashUpdated: () => {},
				oneTapProgress: () => {},
			});

			const job = overview.startSmartScan(caps);
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");
			expect(pcts).toContain(10);
			expect(pcts).toContain(30);
			expect(pcts).toContain(50);
			expect(pcts).toContain(70);
			expect(pcts).toContain(90);
			expect(pcts).toContain(95);
			expect(pcts.at(-1)).toBe(100);
		});

		test("classifies Action Needed for critical disk space or security updates", async () => {
			const caps = createCaps();
			const { overview: diskCrit } = buildUnitOverview({
				caps,
				env: {
					measureDiskSpace: () => ({ freeBytes: 2 * GB, totalBytes: 100 * GB }),
				},
			});
			const job1 = diskCrit.startSmartScan(caps);
			await waitForJobTerminal(db, job1.jobId);
			const critSummary = diskCrit.getCachedOverview();
			expect(critSummary?.status).toBe("Action Needed");
			expect(critSummary?.statusReason).toContain("Critically low disk space");

			const { overview: secUpdate } = buildUnitOverview({
				caps,
				ports: {
					updates: {
						probeSummary: async () =>
							makeUpdateSummary({
								items: [
									{
										name: "kernel",
										source: "dnf",
										currentVersion: "6.11",
										newVersion: "6.12",
										tags: ["security", "kernel"],
									},
								],
							}),
					},
				},
			});
			const job2 = secUpdate.startSmartScan(caps);
			await waitForJobTerminal(db, job2.jobId);
			const secSummary = secUpdate.getCachedOverview();
			expect(secSummary?.status).toBe("Action Needed");
			expect(secSummary?.statusReason).toContain("Security updates available");
		});

		test("classifies Attention for low disk warn, failed units, reboot, updates, firmware, or >1GB caches", async () => {
			const caps = createCaps();
			const { overview } = buildUnitOverview({
				caps,
				env: {
					measureDiskSpace: () => ({ freeBytes: 8 * GB, totalBytes: 100 * GB }),
				},
				ports: {
					telemetry: {
						getLatestSnapshot: async () => ({
							failedUnits: ["cups.service"],
						}),
					},
					updates: {
						probeSummary: async () =>
							makeUpdateSummary({
								rebootRequired: true,
								items: [
									{
										name: "bash",
										source: "dnf",
										currentVersion: "5.2.36",
										newVersion: "5.2.37",
										tags: [],
									},
								],
							}),
					},
					firmware: {
						getCachedReport: () => ({
							firmwareUpdates: [
								{
									deviceId: "dev1",
									deviceName: "NVMe",
									vendor: "Samsung",
									currentVersion: "1.0",
									newVersion: "1.1",
									requiresReboot: true,
									isOfflineUpdate: false,
								},
							],
						}),
					},
					cleaner: {
						runPreviewNow: async () => ({
							items: [makePreviewItem("thumbnails", 2 * GB, false)],
						}),
					},
				},
			});

			const job = overview.startSmartScan(caps);
			await waitForJobTerminal(db, job.jobId);
			const summary = overview.getCachedOverview();
			expect(summary?.status).toBe("Attention");
			expect(summary?.statusReason).toContain("Low disk space");
			expect(summary?.statusReason).toContain("1 failed systemd unit(s)");
			expect(summary?.statusReason).toContain("System reboot required");
			expect(summary?.statusReason).toContain("1 pending update(s)");
			expect(summary?.statusReason).toContain("1 firmware update(s)");
			expect(summary?.statusReason).toContain("Safe cleanup caches > 1 GB");
		});

		test("startSmartScan passes refresh=true to telemetry.getLatestSnapshot and reflects updated failedUnitsCount", async () => {
			const caps = createCaps();
			const refreshArgs: Array<boolean | undefined> = [];
			let dynamicFailedUnits = ["cups.service", "nginx.service"];
			const { overview } = buildUnitOverview({
				caps,
				ports: {
					telemetry: {
						getLatestSnapshot: async (refresh?: boolean) => {
							refreshArgs.push(refresh);
							return { failedUnits: dynamicFailedUnits };
						},
					},
				},
			});

			const job1 = overview.startSmartScan(caps);
			await waitForJobTerminal(db, job1.jobId);
			expect(refreshArgs).toEqual([true]);
			expect(overview.getCachedOverview()?.failedUnitsCount).toBe(2);

			dynamicFailedUnits = [];
			const job2 = overview.startSmartScan(caps);
			await waitForJobTerminal(db, job2.jobId);
			expect(refreshArgs).toEqual([true, true]);
			expect(overview.getCachedOverview()?.failedUnitsCount).toBe(0);
		});

		test("startSmartScan slow telemetry abort leaves getCachedOverview() null", async () => {
			const caps = createCaps();
			let telemetryStartedResolve: (() => void) | undefined;
			const telemetryStarted = new Promise<void>((resolve) => {
				telemetryStartedResolve = resolve;
			});
			let unblockTelemetry: (() => void) | undefined;

			const { overview } = buildUnitOverview({
				caps,
				ports: {
					telemetry: {
						getLatestSnapshot: async () => {
							telemetryStartedResolve?.();
							await new Promise<void>((resolve) => {
								unblockTelemetry = resolve;
							});
							return { failedUnits: ["cups.service"] };
						},
					},
				},
			});

			const job = overview.startSmartScan(caps);
			await telemetryStarted;
			await supervisor.cancelJob(job.jobId);
			unblockTelemetry?.();

			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("cancelled");
			expect(overview.getCachedOverview()).toBeNull();
		});

		test("startSmartScan forwards ctx.signal to telemetry.getLatestSnapshot and aborts cleanly on cancelJob", async () => {
			const caps = createCaps();
			let receivedSignal: AbortSignal | undefined;
			let telemetryStartedResolve: (() => void) | undefined;
			const telemetryStarted = new Promise<void>((resolve) => {
				telemetryStartedResolve = resolve;
			});

			const { overview } = buildUnitOverview({
				caps,
				ports: {
					telemetry: {
						getLatestSnapshot: async (_refresh, signal) => {
							receivedSignal = signal;
							telemetryStartedResolve?.();
							return await new Promise((_resolve, reject) => {
								if (signal?.aborted) {
									reject(new Error("aborted"));
									return;
								}
								signal?.addEventListener(
									"abort",
									() => reject(new Error("aborted")),
									{ once: true },
								);
							});
						},
					},
				},
			});

			const job = overview.startSmartScan(caps);
			await telemetryStarted;
			expect(receivedSignal).toBeDefined();
			expect(receivedSignal?.aborted).toBe(false);

			await supervisor.cancelJob(job.jobId);
			expect(receivedSignal?.aborted).toBe(true);

			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("cancelled");
			expect(overview.getCachedOverview()).toBeNull();
		});
	});

	describe("startOneTapOptimize state machine & progress weights", () => {
		test("emits weighted progress percentages and completes full step lifecycle", async () => {
			db.updateSettings({ privilegeLeaseTimeout: "after-task" });
			const caps = createCaps();
			const { transport, spawnCount } = createRecordingTransport(() => ({
				ok: true,
			}));

			const appliedOrder: string[] = [];
			let updatesApplied = false;
			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						probeSummary: async () =>
							makeUpdateSummary({
								items: updatesApplied
									? []
									: [
											{
												name: "bash",
												source: "dnf",
												currentVersion: "5.2.36",
												newVersion: "5.2.37",
												tags: [],
											},
											{
												name: "org.mozilla.firefox",
												source: "flatpak",
												currentVersion: "132.0",
												newVersion: "133.0",
												tags: [],
											},
										],
								previewDigestBySource: { dnf: "d1", flatpak: "f1" },
							}),
						evaluateOneTapEligibility: (summary) =>
							summary.items.length === 0
								? {
										native: { eligible: false, count: 0 },
										flatpak: { eligible: false, count: 0 },
									}
								: {
										native: {
											eligible: true,
											source: "dnf",
											count: 2,
											digest: "d1",
										},
										flatpak: {
											eligible: true,
											count: 1,
											digest: "f1",
										},
									},
						applyWithPrivilegedSession: async (_ctx, priv, opts) => {
							await priv.execute({
								action: "pkg_upgrade",
								params: {
									manager: opts.source as "dnf" | "flatpak",
									scope: "system",
								},
							});
							updatesApplied = true;
							appliedOrder.push(`update:${opts.source}`);
							return { upgradedCount: opts.expectedCount ?? 1 };
						},
					},
					cleaner: {
						runPreviewNow: async () => ({
							items: [
								makePreviewItem("journal_vacuum", 512, true),
								makePreviewItem("thumbnails", 128, false),
							],
						}),
						getOneTapSafeTargets: () => ({
							privilegedIds: ["journal_vacuum"],
							unprivilegedIds: ["thumbnails"],
						}),
						applyPrivilegedTargetsWithSession: async (_ctx, priv, ids) => {
							await priv.execute({
								action: "journal_vacuum",
								params: { retention: "7d" },
							});
							appliedOrder.push(`priv:${ids.join(",")}`);
							return { applied: ids, freedBytes: 512, errors: [] };
						},
						applyUnprivilegedTargets: (_ctx, ids) => {
							appliedOrder.push(`unpriv:${ids.join(",")}`);
							return { applied: ids, freedBytes: 128 };
						},
					},
				},
			});

			const events: OneTapOptimizeReport[] = [];
			bus.attachSink({
				jobUpdated: () => {},
				jobLogBatch: () => {},
				storageTreeDelta: () => {},
				telemetryTick: () => {},
				privilegeStateChanged: () => {},
				trashUpdated: () => {},
				oneTapProgress: (r) => events.push(r),
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");
			expect(spawnCount()).toBe(1);
			expect(appliedOrder).toEqual([
				"update:dnf",
				"update:flatpak",
				"priv:journal_vacuum",
				"unpriv:thumbnails",
			]);

			const pcts = events.map((e) => e.progressPct);
			// Expected weighted milestones: 4 (scan) -> 15 (plan) -> 42 (+30) -> 60 (+20) -> 78 (+20) -> 92 (+15) -> 95 (verify) -> 100
			expect(pcts).toContain(4);
			expect(pcts).toContain(15);
			expect(pcts).toContain(42);
			expect(pcts).toContain(60);
			expect(pcts).toContain(78);
			expect(pcts).toContain(92);
			expect(pcts).toContain(95);
			expect(pcts.at(-1)).toBe(100);

			const saved = overview.getLatestOneTapReport();
			expect(saved?.phase).toBe("completed");
			expect(saved?.updatedPackagesCount).toBe(3);
			expect(saved?.freedBytes).toBe(640);
			expect(saved?.noOp).toBe(false);
			expect(saved?.steps.every((s) => s.status === "succeeded")).toBe(true);
		});

		test("cancels cleanly mid-pkg_upgrade without running unprivileged cleanup", async () => {
			const caps = createCaps();
			let unblockUpgrade: (() => void) | undefined;
			let upgradeStartedResolve: (() => void) | undefined;
			const upgradeStarted = new Promise<void>((r) => {
				upgradeStartedResolve = r;
			});
			let unprivCalled = false;

			const { transport } = createRecordingTransport(() => ({ ok: true }));
			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async (ctx) => {
							upgradeStartedResolve?.();
							await new Promise<void>((resolve, reject) => {
								const onAbort = () =>
									reject(new AppError("Cancelled", "Cancelled during upgrade"));
								if (ctx.signal.aborted) {
									onAbort();
									return;
								}
								ctx.signal.addEventListener("abort", onAbort, { once: true });
								unblockUpgrade = resolve;
							});
							return { upgradedCount: 1 };
						},
					},
					cleaner: {
						getOneTapSafeTargets: () => ({
							privilegedIds: [],
							unprivilegedIds: ["thumbnails"],
						}),
						applyUnprivilegedTargets: () => {
							unprivCalled = true;
							return { applied: ["thumbnails"], freedBytes: 10 };
						},
					},
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			await upgradeStarted;
			await supervisor.cancelJob(job.jobId);
			unblockUpgrade?.();

			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("cancelled");
			expect(unprivCalled).toBe(false);

			const report = overview.getLatestOneTapReport();
			expect(report?.phase).toBe("cancelled");
			expect(report?.steps.find((s) => s.id === "update_native")?.status).toBe(
				"cancelled",
			);
			expect(
				report?.steps.find((s) => s.id === "clean_safe_unpriv")?.status,
			).toBe("cancelled");
			expect(report?.steps.find((s) => s.id === "verify_health")?.status).toBe(
				"cancelled",
			);
		});

		test("cancels cleanly mid-unprivileged scan_diagnose without spawning helper", async () => {
			const caps = createCaps();
			let spawned = false;
			const transport: HelperTransport = {
				async spawn() {
					spawned = true;
					throw new Error("Should not spawn during cancelled scan_diagnose");
				},
			};

			let scanStartedResolve: (() => void) | undefined;
			const scanStarted = new Promise<void>((r) => {
				scanStartedResolve = r;
			});

			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					cleaner: {
						runPreviewNow: async (signal) => {
							scanStartedResolve?.();
							await new Promise<void>((resolve, reject) => {
								const onAbort = () =>
									reject(new AppError("Cancelled", "Scan aborted"));
								if (signal?.aborted) {
									onAbort();
									return;
								}
								signal?.addEventListener("abort", onAbort, { once: true });
								setTimeout(resolve, 1000);
							});
							return { items: [] };
						},
					},
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			await scanStarted;
			await supervisor.cancelJob(job.jobId);

			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("cancelled");
			expect(spawned).toBe(false);

			const report = overview.getLatestOneTapReport();
			expect(report?.phase).toBe("cancelled");
			expect(report?.steps.find((s) => s.id === "scan_diagnose")?.status).toBe(
				"cancelled",
			);
			expect(report?.steps.find((s) => s.id === "update_native")?.status).toBe(
				"cancelled",
			);
		});

		test("aborts cleanly with zero unprivileged deletes on PolkitDenied", async () => {
			const caps = createCaps();
			const deniedTransport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let exitCb: ((code: number, stderr: string) => void) | undefined;
					setTimeout(() => {
						exitCb?.(126, "Not authorized");
					}, 2);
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

			let unprivCalled = false;
			const { overview } = buildUnitOverview({
				caps,
				transport: deniedTransport,
				ports: {
					cleaner: {
						getOneTapSafeTargets: () => ({
							privilegedIds: ["journal_vacuum"],
							unprivilegedIds: ["thumbnails"],
						}),
						applyPrivilegedTargetsWithSession: async (_ctx, priv) => {
							await priv.execute({
								action: "journal_vacuum",
								params: { retention: "7d" },
							});
							return {
								applied: ["journal_vacuum"],
								freedBytes: 64,
								errors: [],
							};
						},
						applyUnprivilegedTargets: () => {
							unprivCalled = true;
							return { applied: ["thumbnails"], freedBytes: 64 };
						},
					},
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("failed");
			expect(rec.errorCode).toBe("PolkitDenied");
			expect(unprivCalled).toBe(false);

			const report = overview.getLatestOneTapReport();
			expect(report?.phase).toBe("failed");
			expect(report?.errorCode).toBe("PolkitDenied");
		});

		test("continues remaining safe steps when native update fails with LockBusy", async () => {
			const caps = createCaps();
			const { transport } = createRecordingTransport(() => ({ ok: true }));
			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: true, count: 1 },
						}),
						applyWithPrivilegedSession: async (_ctx, _priv, opts) => {
							if (opts.source === "dnf") {
								throw new AppError(
									"LockBusy",
									"DNF transaction lock is active",
								);
							}
							return { upgradedCount: opts.expectedCount ?? 1 };
						},
					},
					cleaner: {
						getOneTapSafeTargets: () => ({
							privilegedIds: [],
							unprivilegedIds: ["thumbnails"],
						}),
						applyUnprivilegedTargets: (_ctx, ids) => ({
							applied: ids,
							freedBytes: 256,
						}),
					},
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");

			const report = overview.getLatestOneTapReport();
			expect(report?.steps.find((s) => s.id === "update_native")?.status).toBe(
				"failed",
			);
			expect(report?.steps.find((s) => s.id === "update_flatpak")?.status).toBe(
				"succeeded",
			);
			expect(
				report?.steps.find((s) => s.id === "clean_safe_unpriv")?.status,
			).toBe("succeeded");
			expect(report?.failedCount).toBe(1);
			expect(report?.updatedPackagesCount).toBe(1);
			expect(report?.freedBytes).toBe(256);
		});

		test("skips privileged steps and runs unprivileged cleanup when helper is not installed", async () => {
			const caps = createCaps({ hasHelperInstalled: false });
			let spawned = false;
			const transport: HelperTransport = {
				async spawn() {
					spawned = true;
					throw new Error("Should not spawn when helper missing");
				},
			};

			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: true, count: 1 },
						}),
					},
					cleaner: {
						getOneTapSafeTargets: () => ({
							privilegedIds: ["journal_vacuum"],
							unprivilegedIds: ["thumbnails"],
						}),
						applyUnprivilegedTargets: (_ctx, ids) => ({
							applied: ids,
							freedBytes: 512,
						}),
					},
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");
			expect(spawned).toBe(false);

			const report = overview.getLatestOneTapReport();
			expect(report?.steps.find((s) => s.id === "update_native")?.status).toBe(
				"skipped",
			);
			expect(report?.steps.find((s) => s.id === "update_flatpak")?.status).toBe(
				"skipped",
			);
			expect(
				report?.steps.find((s) => s.id === "clean_safe_priv")?.status,
			).toBe("skipped");
			expect(
				report?.steps.find((s) => s.id === "clean_safe_unpriv")?.status,
			).toBe("succeeded");
			expect(report?.freedBytes).toBe(512);
		});

		test("completes cleanly as no-op when system is already updated and clean", async () => {
			const caps = createCaps();
			const { overview } = buildUnitOverview({ caps });

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");

			const report = overview.getLatestOneTapReport();
			expect(report?.phase).toBe("completed");
			expect(report?.progressPct).toBe(100);
			expect(report?.noOp).toBe(true);
			expect(report?.skippedCount).toBe(4);
		});

		test("threads captured scan and post-update previewItems to cleaner apply methods despite singleton overwrite", async () => {
			const caps = createCaps();
			const { transport } = createRecordingTransport(() => ({ ok: true }));

			const scanPreviewItems: CleanupPreviewItem[] = [
				makePreviewItem("pkg_cache_old", 111, true),
				makePreviewItem("thumbnails", 222, false),
			];
			const postUpdatePreviewItems: CleanupPreviewItem[] = [
				makePreviewItem("pkg_cache_old", 333, true),
				makePreviewItem("thumbnails", 444, false),
			];
			let previewCallCount = 0;
			let activeSingletonItems: CleanupPreviewItem[] = [];
			let receivedPrivPreviewItems: CleanupPreviewItem[] | undefined;
			let receivedUnprivPreviewItems: CleanupPreviewItem[] | undefined;

			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async () => ({ upgradedCount: 1 }),
					},
					cleaner: {
						runPreviewNow: async () => {
							previewCallCount += 1;
							if (previewCallCount === 1) {
								activeSingletonItems = scanPreviewItems;
								return { items: scanPreviewItems };
							}
							if (previewCallCount === 2) {
								activeSingletonItems = postUpdatePreviewItems;
								return { items: postUpdatePreviewItems };
							}
							// Simulate a concurrent/final verify scan overwriting the cleaner singleton.
							activeSingletonItems = [
								makePreviewItem("pkg_cache_old", 999, true),
								makePreviewItem("thumbnails", 999, false),
							];
							return { items: activeSingletonItems };
						},
						getOneTapSafeTargets: (items) => {
							const src = items ?? activeSingletonItems;
							return {
								privilegedIds: src
									.filter((i) => i.requiresPrivilege)
									.map((i) => i.id),
								unprivilegedIds: src
									.filter((i) => !i.requiresPrivilege)
									.map((i) => i.id),
							};
						},
						applyPrivilegedTargetsWithSession: async (
							_ctx,
							_priv,
							ids,
							opts,
						) => {
							receivedPrivPreviewItems = opts?.previewItems;
							// Simulate concurrent overwrite right after post-update preview.
							activeSingletonItems = [];
							return {
								applied: ids,
								freedBytes: 333,
								errors: [],
							};
						},
						applyUnprivilegedTargets: (_ctx, ids, opts) => {
							receivedUnprivPreviewItems = opts?.previewItems;
							return {
								applied: ids,
								freedBytes: 444,
							};
						},
					},
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");
			expect(receivedPrivPreviewItems).toEqual(postUpdatePreviewItems);
			expect(receivedUnprivPreviewItems).toEqual(postUpdatePreviewItems);

			// Scan-only path (no updates applied) must thread scanRes.cleanPreview.items directly.
			let scanOnlyPrivItems: CleanupPreviewItem[] | undefined;
			let scanOnlyUnprivItems: CleanupPreviewItem[] | undefined;
			const { overview: scanOnlyOverview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					cleaner: {
						runPreviewNow: async () => ({ items: scanPreviewItems }),
						getOneTapSafeTargets: () => ({
							privilegedIds: ["pkg_cache_old"],
							unprivilegedIds: ["thumbnails"],
						}),
						applyPrivilegedTargetsWithSession: async (
							_ctx,
							_priv,
							ids,
							opts,
						) => {
							scanOnlyPrivItems = opts?.previewItems;
							return { applied: ids, freedBytes: 111, errors: [] };
						},
						applyUnprivilegedTargets: (_ctx, ids, opts) => {
							scanOnlyUnprivItems = opts?.previewItems;
							return { applied: ids, freedBytes: 222 };
						},
					},
				},
			});
			const scanOnlyJob = scanOnlyOverview.startOneTapOptimize(caps, {
				networkOnline: true,
			});
			const scanOnlyRec = await waitForJobTerminal(db, scanOnlyJob.jobId);
			expect(scanOnlyRec.status).toBe("succeeded");
			expect(scanOnlyPrivItems).toEqual(scanPreviewItems);
			expect(scanOnlyUnprivItems).toEqual(scanPreviewItems);
		});

		test("uses live checkNetworkOnline over stale capabilities.networkOnline and lets explicit opts.networkOnline bypass probe", async () => {
			const seen: Array<{
				refresh: boolean | undefined;
				onlineArg: boolean;
			}> = [];
			const runProbeScenario = async (
				capsOnline: boolean,
				liveOnline: boolean,
				explicitOpt?: boolean,
			) => {
				let probeCalls = 0;
				const { overview } = buildUnitOverview({
					caps: createCaps({ networkOnline: capsOnline }),
					env: {
						checkNetworkOnline: async () => {
							probeCalls += 1;
							return liveOnline;
						},
					},
					ports: {
						updates: {
							probeSummary: async (refresh) => {
								seen.push({ refresh, onlineArg: false });
								return makeUpdateSummary();
							},
							evaluateOneTapEligibility: (_summary, networkOnline) => {
								const last = seen.at(-1);
								if (last) last.onlineArg = networkOnline;
								return {
									native: { eligible: false, count: 0 },
									flatpak: { eligible: false, count: 0 },
								};
							},
						},
					},
				});

				const job = overview.startOneTapOptimize(
					createCaps({ networkOnline: capsOnline }),
					explicitOpt === undefined
						? undefined
						: { networkOnline: explicitOpt },
				);
				const rec = await waitForJobTerminal(db, job.jobId);
				expect(rec.status).toBe("succeeded");
				return probeCalls;
			};

			// Stale false overridden by live true
			expect(await runProbeScenario(false, true)).toBe(1);
			expect(seen.at(0)).toEqual({ refresh: true, onlineArg: true });

			// Stale true overridden by live false
			expect(await runProbeScenario(true, false)).toBe(1);
			expect(seen.at(2)).toEqual({ refresh: false, onlineArg: false });

			// Explicit opts.networkOnline bypasses checkNetworkOnline in both directions
			expect(await runProbeScenario(false, false, true)).toBe(0);
			expect(seen.at(4)).toEqual({ refresh: true, onlineArg: true });

			expect(await runProbeScenario(true, true, false)).toBe(0);
			expect(seen.at(6)).toEqual({ refresh: false, onlineArg: false });
		});

		test("reconciles dropped clean_safe_priv after package updates as skipped and keeps progress valid", async () => {
			const { transport } = createRecordingTransport(() => ({ ok: true }));
			const caps = createCaps();
			let previewPass = 0;
			let privCleanCalled = false;

			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async () => ({ upgradedCount: 1 }),
					},
					cleaner: {
						runPreviewNow: async () => {
							previewPass += 1;
							if (previewPass === 1) {
								return {
									items: [makePreviewItem("journal_vacuum", 512, true)],
								};
							}
							return { items: [] };
						},
						getOneTapSafeTargets: safeTargetsFromItems,
						applyPrivilegedTargetsWithSession: async () => {
							privCleanCalled = true;
							return { applied: [], freedBytes: 0, errors: [] };
						},
					},
				},
			});

			const pcts: number[] = [];
			bus.attachSink({
				jobUpdated: () => {},
				jobLogBatch: () => {},
				storageTreeDelta: () => {},
				telemetryTick: () => {},
				privilegeStateChanged: () => {},
				trashUpdated: () => {},
				oneTapProgress: (r) => pcts.push(r.progressPct),
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");
			expect(privCleanCalled).toBe(false);

			const report = overview.getLatestOneTapReport();
			const privStep = report?.steps.find((s) => s.id === "clean_safe_priv");
			expect(privStep?.status).toBe("skipped");
			expect(privStep?.detail).toBe("No system caches or old logs to clean");
			expect(report?.skippedCount).toBe(3);

			for (let i = 1; i < pcts.length; i++) {
				expect(pcts[i]).toBeGreaterThanOrEqual(pcts[i - 1] ?? 0);
			}
			expect(pcts).toContain(61);
			expect(pcts).toContain(92);
			expect(pcts.at(-1)).toBe(100);
		});

		test("reconciles activated clean_safe_unpriv after package updates with cleared detail and monotonic progress", async () => {
			const { transport } = createRecordingTransport(() => ({ ok: true }));
			const caps = createCaps();
			let previewPass = 0;

			const { overview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async () => ({ upgradedCount: 1 }),
					},
					cleaner: {
						runPreviewNow: async () => {
							previewPass += 1;
							if (previewPass === 1) {
								return { items: [] };
							}
							return { items: [makePreviewItem("thumbnails", 256, false)] };
						},
						getOneTapSafeTargets: safeTargetsFromItems,
						applyUnprivilegedTargets: (_ctx, ids) => ({
							applied: ids,
							freedBytes: 256,
						}),
					},
				},
			});

			const events: OneTapOptimizeReport[] = [];
			bus.attachSink({
				jobUpdated: () => {},
				jobLogBatch: () => {},
				storageTreeDelta: () => {},
				telemetryTick: () => {},
				privilegeStateChanged: () => {},
				trashUpdated: () => {},
				oneTapProgress: (r) => events.push(r),
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("succeeded");

			const activatedEvent = events.find((e) => {
				const step = e.steps.find((s) => s.id === "clean_safe_unpriv");
				return (
					e.steps.find((s) => s.id === "update_native")?.status ===
						"succeeded" && step?.status === "pending"
				);
			});
			expect(activatedEvent).toBeDefined();
			expect(
				activatedEvent?.steps.find((s) => s.id === "clean_safe_unpriv")?.detail,
			).toBeUndefined();
			expect(activatedEvent?.skippedCount).toBe(2);

			const pcts = events.map((e) => e.progressPct);
			for (let i = 1; i < pcts.length; i++) {
				expect(pcts[i]).toBeGreaterThanOrEqual(pcts[i - 1] ?? 0);
			}
			expect(pcts.at(-1)).toBe(100);

			const report = overview.getLatestOneTapReport();
			expect(
				report?.steps.find((s) => s.id === "clean_safe_unpriv")?.status,
			).toBe("succeeded");
			expect(report?.freedBytes).toBe(256);
			expect(report?.skippedCount).toBe(2);
		});

		test("handles post-update cleanup symmetry swap and cancel-after-activation cleanly", async () => {
			const { transport } = createRecordingTransport(() => ({ ok: true }));
			const caps = createCaps();

			// Part 1: symmetry swap (priv pending -> skipped, unpriv skipped -> pending -> succeeded)
			let swapPreviewPass = 0;
			let swapPrivCalled = false;
			const { overview: swapOverview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async () => ({ upgradedCount: 1 }),
					},
					cleaner: {
						runPreviewNow: async () => {
							swapPreviewPass += 1;
							if (swapPreviewPass === 1) {
								return {
									items: [makePreviewItem("journal_vacuum", 512, true)],
								};
							}
							return { items: [makePreviewItem("thumbnails", 128, false)] };
						},
						getOneTapSafeTargets: safeTargetsFromItems,
						applyPrivilegedTargetsWithSession: async () => {
							swapPrivCalled = true;
							return { applied: [], freedBytes: 0, errors: [] };
						},
						applyUnprivilegedTargets: (_ctx, ids) => ({
							applied: ids,
							freedBytes: 128,
						}),
					},
				},
			});

			const swapPcts: number[] = [];
			bus.attachSink({
				jobUpdated: () => {},
				jobLogBatch: () => {},
				storageTreeDelta: () => {},
				telemetryTick: () => {},
				privilegeStateChanged: () => {},
				trashUpdated: () => {},
				oneTapProgress: (r) => swapPcts.push(r.progressPct),
			});

			const swapJob = swapOverview.startOneTapOptimize(caps, {
				networkOnline: true,
			});
			const swapRec = await waitForJobTerminal(db, swapJob.jobId);
			expect(swapRec.status).toBe("succeeded");
			expect(swapPrivCalled).toBe(false);
			for (let i = 1; i < swapPcts.length; i++) {
				expect(swapPcts[i]).toBeGreaterThanOrEqual(swapPcts[i - 1] ?? 0);
			}
			expect(swapPcts).toContain(61);
			expect(swapPcts).toContain(66);
			expect(swapPcts).toContain(92);

			const swapReport = swapOverview.getLatestOneTapReport();
			expect(
				swapReport?.steps.find((s) => s.id === "clean_safe_priv")?.status,
			).toBe("skipped");
			expect(
				swapReport?.steps.find((s) => s.id === "clean_safe_unpriv")?.status,
			).toBe("succeeded");
			expect(swapReport?.freedBytes).toBe(128);
			expect(swapReport?.skippedCount).toBe(2);

			// Part 2: cancel-after-activation marks newly-activated pending steps as cancelled with cleared detail
			let cancelPreviewPass = 0;
			let unprivCalledOnCancel = false;
			let privCleanStartedResolve: (() => void) | undefined;
			const privCleanStarted = new Promise<void>((r) => {
				privCleanStartedResolve = r;
			});
			let unblockPrivClean: (() => void) | undefined;

			const { overview: cancelOverview } = buildUnitOverview({
				caps,
				transport,
				ports: {
					updates: {
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async () => ({ upgradedCount: 1 }),
					},
					cleaner: {
						runPreviewNow: async () => {
							cancelPreviewPass += 1;
							if (cancelPreviewPass === 1) {
								return { items: [] };
							}
							return {
								items: [
									makePreviewItem("journal_vacuum", 512, true),
									makePreviewItem("thumbnails", 128, false),
								],
							};
						},
						getOneTapSafeTargets: safeTargetsFromItems,
						applyPrivilegedTargetsWithSession: async (ctx) => {
							privCleanStartedResolve?.();
							await new Promise<void>((resolve, reject) => {
								const onAbort = () =>
									reject(new AppError("Cancelled", "Cancelled during clean"));
								if (ctx.signal.aborted) {
									onAbort();
									return;
								}
								ctx.signal.addEventListener("abort", onAbort, { once: true });
								unblockPrivClean = resolve;
							});
							return { applied: [], freedBytes: 0, errors: [] };
						},
						applyUnprivilegedTargets: () => {
							unprivCalledOnCancel = true;
							return { applied: [], freedBytes: 0 };
						},
					},
				},
			});

			const cancelJob = cancelOverview.startOneTapOptimize(caps, {
				networkOnline: true,
			});
			await privCleanStarted;
			await supervisor.cancelJob(cancelJob.jobId);
			unblockPrivClean?.();

			const cancelRec = await waitForJobTerminal(db, cancelJob.jobId);
			expect(cancelRec.status).toBe("cancelled");
			expect(unprivCalledOnCancel).toBe(false);

			const cancelReport = cancelOverview.getLatestOneTapReport();
			expect(cancelReport?.phase).toBe("cancelled");
			expect(
				cancelReport?.steps.find((s) => s.id === "clean_safe_priv")?.status,
			).toBe("cancelled");
			const unprivStep = cancelReport?.steps.find(
				(s) => s.id === "clean_safe_unpriv",
			);
			expect(unprivStep?.status).toBe("cancelled");
			expect(unprivStep?.detail).toBeUndefined();
			expect(cancelReport?.skippedCount).toBe(1);
		});

		test("startOneTapOptimize verify_health slow telemetry abort preserves initial snapshot and marks verify_health cancelled", async () => {
			const caps = createCaps({ hasHelperInstalled: false });
			let telemetryCalls = 0;
			let verifyTelemetryStartedResolve: (() => void) | undefined;
			const verifyTelemetryStarted = new Promise<void>((resolve) => {
				verifyTelemetryStartedResolve = resolve;
			});
			let unblockVerifyTelemetry: (() => void) | undefined;

			const { overview } = buildUnitOverview({
				caps,
				ports: {
					telemetry: {
						getLatestSnapshot: async () => {
							telemetryCalls += 1;
							if (telemetryCalls === 1) {
								return { failedUnits: [] };
							}
							verifyTelemetryStartedResolve?.();
							await new Promise<void>((resolve) => {
								unblockVerifyTelemetry = resolve;
							});
							return { failedUnits: ["broken.service"] };
						},
					},
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			await verifyTelemetryStarted;
			const initialCached = overview.getCachedOverview();
			expect(initialCached).not.toBeNull();
			expect(initialCached?.failedUnitsCount).toBe(0);

			await supervisor.cancelJob(job.jobId);
			unblockVerifyTelemetry?.();

			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("cancelled");

			const report = overview.getLatestOneTapReport();
			expect(report?.phase).toBe("cancelled");
			expect(report?.steps.find((s) => s.id === "verify_health")?.status).toBe(
				"cancelled",
			);
			expect(overview.getCachedOverview()?.scannedAt).toBe(
				initialCached?.scannedAt,
			);
			expect(overview.getCachedOverview()?.failedUnitsCount).toBe(0);
		});

		test("pre-entry abort during checkNetworkOnline leaves probes at 0", async () => {
			const caps = createCaps({ hasHelperInstalled: false });
			let probeCalls = 0;
			let onlineStartedResolve: (() => void) | undefined;
			const onlineStarted = new Promise<void>((resolve) => {
				onlineStartedResolve = resolve;
			});
			let unblockOnline: (() => void) | undefined;

			const { overview } = buildUnitOverview({
				caps,
				env: {
					checkNetworkOnline: async () => {
						onlineStartedResolve?.();
						await new Promise<void>((resolve) => {
							unblockOnline = resolve;
						});
						return true;
					},
				},
				ports: {
					cleaner: {
						runPreviewNow: async () => {
							probeCalls += 1;
							return { items: [] };
						},
						getOneTapSafeTargets: safeTargetsFromItems,
					},
					telemetry: {
						getLatestSnapshot: async () => {
							probeCalls += 1;
							return { failedUnits: [] };
						},
					},
					updates: {
						probeSummary: async () => {
							probeCalls += 1;
							return makeUpdateSummary();
						},
					},
					firmware: {
						probeReportNow: async () => {
							probeCalls += 1;
							return { firmwareUpdates: [] };
						},
					},
				},
			});

			const job = overview.startOneTapOptimize(caps);
			await onlineStarted;
			await supervisor.cancelJob(job.jobId);
			unblockOnline?.();

			const rec = await waitForJobTerminal(db, job.jobId);
			expect(rec.status).toBe("cancelled");
			expect(probeCalls).toBe(0);
			expect(overview.getCachedOverview()).toBeNull();
		});

		test("cancel_deferred + PolkitDenied in update_native sets both jobs.status and one-tap-report.phase to failed, while checkCancelled sets cancelled", async () => {
			const caps = createCaps({ packageManagers: ["dnf"] });

			// 1) cancel_deferred + PolkitDenied (non-Cancelled fatal error) => failed
			let frameCb: ((frame: Record<string, unknown>) => void) | undefined;
			let activeReqId = "";
			let resolveStarted!: () => void;
			const started = new Promise<void>((r) => {
				resolveStarted = r;
			});

			const transport1: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					setTimeout(() => {
						frameCb?.({
							type: "ready",
							protocol: 1,
							mode: "session",
							pid: 8101,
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
							if (req.action === "pkg_upgrade") {
								activeReqId = req.id;
								frameCb?.({
									type: "phase",
									id: req.id,
									phase: "preparing",
									cancel_mode: "immediate",
								});
								resolveStarted();
							} else if (req.action === "cancel" && req.target_id) {
								frameCb?.({
									type: "cancel_deferred",
									id: req.target_id,
								});
								frameCb?.({
									type: "error",
									id: activeReqId,
									code: "PolkitDenied",
									message: "Polkit authorization dismissed",
								});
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

			const { overview: overview1, priv: priv1 } = buildUnitOverview({
				caps,
				transport: transport1,
				ports: {
					updates: {
						probeSummary: async () =>
							makeUpdateSummary({
								items: [
									{
										name: "bash",
										source: "dnf",
										currentVersion: "5.2",
										newVersion: "5.3",
										tags: [],
										downloadBytes: 100,
									},
								],
								previewDigestBySource: { dnf: "digest-dnf" },
							}),
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async (_ctx, priv) => {
							await priv.execute({
								action: "pkg_upgrade",
								params: {
									manager: "dnf",
									expected_count: 1,
									preview_digest: "digest-dnf",
								},
							});
							return { upgradedCount: 1, rebootRequired: false };
						},
					},
					cleaner: {
						runPreviewNow: async () => ({
							items: [makePreviewItem("thumbnails", 500, false)],
						}),
						getOneTapSafeTargets: () => ({
							privilegedIds: [],
							unprivilegedIds: ["thumbnails"],
						}),
					},
				},
			});
			void priv1;

			const job1 = overview1.startOneTapOptimize(caps, { networkOnline: true });
			await started;
			await supervisor.cancelJob(job1.jobId);
			const rec1 = await waitForJobTerminal(db, job1.jobId);

			expect(rec1.status).toBe("failed");
			const report1 = db.getLatestScanSnapshot<OneTapOptimizeReport>(
				"one-tap-report",
				"system",
			);
			expect(report1?.phase).toBe("failed");
			expect(report1?.steps.find((s) => s.id === "update_native")?.status).toBe(
				"failed",
			);
			expect(
				report1?.steps.find((s) => s.id === "clean_safe_unpriv")?.status,
			).toBe("cancelled");

			// 2) CommandFailed after cancel_deferred where state.checkCancelled() runs next => Cancelled => both cancelled
			let frameCb2: ((frame: Record<string, unknown>) => void) | undefined;
			let activeReqId2 = "";
			let resolveStarted2!: () => void;
			const started2 = new Promise<void>((r) => {
				resolveStarted2 = r;
			});

			const transport2: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					setTimeout(() => {
						frameCb2?.({
							type: "ready",
							protocol: 1,
							mode: "session",
							pid: 8102,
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
							if (req.action === "pkg_upgrade") {
								activeReqId2 = req.id;
								frameCb2?.({
									type: "phase",
									id: req.id,
									phase: "preparing",
									cancel_mode: "immediate",
								});
								resolveStarted2();
							} else if (req.action === "cancel" && req.target_id) {
								frameCb2?.({
									type: "cancel_deferred",
									id: req.target_id,
								});
								frameCb2?.({
									type: "error",
									id: activeReqId2,
									code: "CommandFailed",
									message: "dnf upgrade failed",
								});
							}
						},
						onFrame: (cb) => {
							frameCb2 = cb;
						},
						onExit: () => {},
						close: () => {},
					};
				},
			};

			const { overview: overview2 } = buildUnitOverview({
				caps,
				transport: transport2,
				ports: {
					updates: {
						probeSummary: async () =>
							makeUpdateSummary({
								items: [
									{
										name: "bash",
										source: "dnf",
										currentVersion: "5.2",
										newVersion: "5.3",
										tags: [],
										downloadBytes: 100,
									},
								],
								previewDigestBySource: { dnf: "digest-dnf" },
							}),
						evaluateOneTapEligibility: () => ({
							native: { eligible: true, source: "dnf", count: 1 },
							flatpak: { eligible: false, count: 0 },
						}),
						applyWithPrivilegedSession: async (_ctx, priv) => {
							await priv.execute({
								action: "pkg_upgrade",
								params: {
									manager: "dnf",
									expected_count: 1,
									preview_digest: "digest-dnf",
								},
							});
							return { upgradedCount: 1, rebootRequired: false };
						},
					},
				},
			});

			const job2 = overview2.startOneTapOptimize(caps, { networkOnline: true });
			await started2;
			await supervisor.cancelJob(job2.jobId);
			const rec2 = await waitForJobTerminal(db, job2.jobId);

			expect(rec2.status).toBe("cancelled");
			const report2 = db.getLatestScanSnapshot<OneTapOptimizeReport>(
				"one-tap-report",
				"system",
			);
			expect(report2?.phase).toBe("cancelled");
		});
	});

	describe("Real-wiring integration with UpdatesService + CleanerService", () => {
		test("executes updates + safe cleanup in a single runJobTask('session') spawn", async () => {
			db.updateSettings({ privilegeLeaseTimeout: "after-task" });
			const thumbDir = join(sandboxDir, "home", ".cache", "thumbnails");
			mkdirSync(thumbDir, { recursive: true });
			const thumbFile = join(thumbDir, "sample.png");
			writeFileSync(thumbFile, "thumb-bytes");

			let upgraded = false;
			const helperCalls: Array<{ action: string; manager?: unknown }> = [];
			const { transport, spawnCount } = createRecordingTransport(
				(action, params) => {
					helperCalls.push({ action, manager: params.manager });
					if (action === "pkg_upgrade") {
						upgraded = true;
					}
					return { ok: true, data: {} };
				},
			);

			const runner: CommandRunner = {
				hasBinary: (bin) => bin === "dnf5" || bin === "flatpak",
				async run(argv) {
					if (argv[0] === "dnf5" && argv[1] === "needs-restarting") {
						return { exitCode: 0, stdout: "", stderr: "" };
					}
					if (argv[0] === "dnf5" && argv[1] === "check-upgrade") {
						return upgraded
							? { exitCode: 0, stdout: "", stderr: "" }
							: {
									exitCode: 100,
									stdout: "bash.x86_64 5.2.37-1.fc44 updates\n",
									stderr: "",
								};
					}
					if (argv[0] === "flatpak" && argv[1] === "remote-ls") {
						return upgraded
							? { exitCode: 0, stdout: "", stderr: "" }
							: {
									exitCode: 0,
									stdout: "app/org.mozilla.firefox/x86_64/stable\t133.0\n",
									stderr: "",
								};
					}
					if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
						return {
							exitCode: 0,
							stdout:
								"Archived and active journals take up 128.0M in the file system.\n",
							stderr: "",
						};
					}
					return { exitCode: 1, stdout: "", stderr: "" };
				},
				async stream() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
			};

			const caps = createCaps({ hasJournalctl: true });
			const priv = new PrivilegeSessionManager(bus, transport);
			priv.configure({
				helperInstalled: caps.hasHelperInstalled,
				helperPath: caps.helperPath,
				polkitAgentDetected: caps.hasPolkitAgent,
				leaseTimeout: db.getSettings().privilegeLeaseTimeout,
			});
			const trashService = new TrashService(db, bus);

			const cleaner = createCleanerSlice({
				supervisor,
				db,
				runner,
				privilegeSession: priv,
				trashService,
				getCapabilities: () => caps,
				env: {
					homeDir: join(sandboxDir, "home"),
					xdgCacheHome: join(sandboxDir, "home", ".cache"),
					xdgDataHome: join(sandboxDir, "home", ".local", "share"),
					procRoot: join(sandboxDir, "empty-proc"),
					coredumpDir: join(sandboxDir, "empty-core"),
				},
			});
			const updates = new UpdatesService({
				supervisor,
				db,
				runner,
				privilegeSession: priv,
				getCapabilities: () => caps,
				env: {
					sysPowerPath: join(sandboxDir, "empty-power"),
					rebootRequiredPath: join(sandboxDir, "no-reboot-required"),
				},
			});
			const ports = createStubPorts();
			const overview = createOverviewSlice({
				supervisor,
				db,
				bus,
				privilegeSession: priv,
				storage: ports.storage,
				cleaner,
				telemetry: ports.telemetry,
				updates,
				firmware: ports.firmware,
				env: {
					homeDir: join(sandboxDir, "home"),
					measureDiskSpace: () => ({
						freeBytes: 50 * GB,
						totalBytes: 100 * GB,
					}),
					checkNetworkOnline: async () => true,
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);

			expect(rec.status).toBe("succeeded");
			expect(spawnCount()).toBe(1);
			const callKeys = helperCalls.map((c) => `${c.action}:${c.manager ?? ""}`);
			expect(callKeys.slice(0, 2)).toEqual([
				"pkg_upgrade:dnf",
				"pkg_upgrade:flatpak",
			]);
			expect(callKeys.at(-1)).toBe("journal_vacuum:");
			expect(existsSync(thumbFile)).toBe(false);
			const saved = overview.getLatestOneTapReport();
			expect(saved?.phase).toBe("completed");
			expect(saved?.updatedPackagesCount).toBe(2);
			expect(saved?.freedBytes).toBeGreaterThan(0);
			expect(saved?.noOp).toBe(false);
		});

		test("cancelling OneTapOptimize right after clean_safe_priv (journal_vacuum) invalidates cleaner preview & DB snapshot", async () => {
			db.updateSettings({ privilegeLeaseTimeout: "after-task" });
			const thumbDir = join(sandboxDir, "home", ".cache", "thumbnails");
			mkdirSync(thumbDir, { recursive: true });
			writeFileSync(join(thumbDir, "keep-me.png"), "thumb-bytes");

			let upgraded = false;
			const { transport } = createRecordingTransport((action) => {
				if (action === "pkg_upgrade") {
					upgraded = true;
				}
				return { ok: true, data: {} };
			});

			const runner: CommandRunner = {
				hasBinary: (bin) => bin === "dnf5" || bin === "flatpak",
				async run(argv) {
					if (argv[0] === "dnf5" && argv[1] === "needs-restarting") {
						return { exitCode: 0, stdout: "", stderr: "" };
					}
					if (argv[0] === "dnf5" && argv[1] === "check-upgrade") {
						return upgraded
							? { exitCode: 0, stdout: "", stderr: "" }
							: {
									exitCode: 100,
									stdout: "bash.x86_64 5.2.37-1.fc44 updates\n",
									stderr: "",
								};
					}
					if (argv[0] === "flatpak" && argv[1] === "remote-ls") {
						return { exitCode: 0, stdout: "", stderr: "" };
					}
					if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
						return {
							exitCode: 0,
							stdout:
								"Archived and active journals take up 128.0M in the file system.\n",
							stderr: "",
						};
					}
					return { exitCode: 1, stdout: "", stderr: "" };
				},
				async stream() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
			};

			const caps = createCaps({ hasJournalctl: true });
			const priv = new PrivilegeSessionManager(bus, transport);
			priv.configure({
				helperInstalled: caps.hasHelperInstalled,
				helperPath: caps.helperPath,
				polkitAgentDetected: caps.hasPolkitAgent,
				leaseTimeout: db.getSettings().privilegeLeaseTimeout,
			});
			const trashService = new TrashService(db, bus);
			const cleaner = createCleanerSlice({
				supervisor,
				db,
				runner,
				privilegeSession: priv,
				trashService,
				getCapabilities: () => caps,
				env: {
					homeDir: join(sandboxDir, "home"),
					xdgCacheHome: join(sandboxDir, "home", ".cache"),
					xdgDataHome: join(sandboxDir, "home", ".local", "share"),
					procRoot: join(sandboxDir, "empty-proc"),
					coredumpDir: join(sandboxDir, "empty-core"),
				},
			});
			const updates = new UpdatesService({
				supervisor,
				db,
				runner,
				privilegeSession: priv,
				getCapabilities: () => caps,
				env: {
					sysPowerPath: join(sandboxDir, "empty-power"),
					rebootRequiredPath: join(sandboxDir, "no-reboot-required"),
				},
			});
			const ports = createStubPorts();
			const overview = createOverviewSlice({
				supervisor,
				db,
				bus,
				privilegeSession: priv,
				storage: ports.storage,
				cleaner,
				telemetry: ports.telemetry,
				updates,
				firmware: ports.firmware,
				env: {
					homeDir: join(sandboxDir, "home"),
					measureDiskSpace: () => ({
						freeBytes: 50 * GB,
						totalBytes: 100 * GB,
					}),
					checkNetworkOnline: async () => true,
				},
			});

			let capturedHash = "";
			let cancelledTriggered = false;
			bus.attachSink({
				jobUpdated: () => {},
				jobLogBatch: () => {},
				storageTreeDelta: () => {},
				telemetryTick: () => {},
				privilegeStateChanged: () => {},
				trashUpdated: () => {},
				oneTapProgress: (r) => {
					const privStep = r.steps.find((s) => s.id === "clean_safe_priv");
					if (privStep?.status === "running" && !capturedHash) {
						capturedHash = cleaner.getLatestPreview().previewHash;
					}
					if (privStep?.status === "succeeded" && !cancelledTriggered) {
						cancelledTriggered = true;
						void supervisor.cancelJob(r.jobId);
					}
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);

			expect(rec.status).toBe("cancelled");
			expect(capturedHash).not.toBe("");
			expect(cleaner.getLatestPreview()).toEqual({
				items: [],
				previewHash: "",
			});
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
			let caught: unknown;
			try {
				cleaner.startApply(["thumbnails"], { expectedHash: capturedHash });
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("PreviewDrifted");
		});

		test("cancelling OneTapOptimize right after clean_safe_unpriv (thumbnails) invalidates cleaner preview & DB snapshot", async () => {
			db.updateSettings({ privilegeLeaseTimeout: "after-task" });
			const thumbDir = join(sandboxDir, "home", ".cache", "thumbnails");
			mkdirSync(thumbDir, { recursive: true });
			const thumbFile = join(thumbDir, "sample-unpriv.png");
			writeFileSync(thumbFile, "thumb-bytes");

			let upgraded = false;
			const { transport } = createRecordingTransport((action) => {
				if (action === "pkg_upgrade") {
					upgraded = true;
				}
				return { ok: true, data: {} };
			});

			const runner: CommandRunner = {
				hasBinary: (bin) => bin === "dnf5" || bin === "flatpak",
				async run(argv) {
					if (argv[0] === "dnf5" && argv[1] === "needs-restarting") {
						return { exitCode: 0, stdout: "", stderr: "" };
					}
					if (argv[0] === "dnf5" && argv[1] === "check-upgrade") {
						return upgraded
							? { exitCode: 0, stdout: "", stderr: "" }
							: {
									exitCode: 100,
									stdout: "bash.x86_64 5.2.37-1.fc44 updates\n",
									stderr: "",
								};
					}
					if (argv[0] === "flatpak" && argv[1] === "remote-ls") {
						return { exitCode: 0, stdout: "", stderr: "" };
					}
					return { exitCode: 1, stdout: "", stderr: "" };
				},
				async stream() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
			};

			const caps = createCaps({ hasJournalctl: false });
			const priv = new PrivilegeSessionManager(bus, transport);
			priv.configure({
				helperInstalled: caps.hasHelperInstalled,
				helperPath: caps.helperPath,
				polkitAgentDetected: caps.hasPolkitAgent,
				leaseTimeout: db.getSettings().privilegeLeaseTimeout,
			});
			const trashService = new TrashService(db, bus);
			const cleaner = createCleanerSlice({
				supervisor,
				db,
				runner,
				privilegeSession: priv,
				trashService,
				getCapabilities: () => caps,
				env: {
					homeDir: join(sandboxDir, "home"),
					xdgCacheHome: join(sandboxDir, "home", ".cache"),
					xdgDataHome: join(sandboxDir, "home", ".local", "share"),
					procRoot: join(sandboxDir, "empty-proc"),
					coredumpDir: join(sandboxDir, "empty-core"),
				},
			});
			const updates = new UpdatesService({
				supervisor,
				db,
				runner,
				privilegeSession: priv,
				getCapabilities: () => caps,
				env: {
					sysPowerPath: join(sandboxDir, "empty-power"),
					rebootRequiredPath: join(sandboxDir, "no-reboot-required"),
				},
			});
			const ports = createStubPorts();
			const overview = createOverviewSlice({
				supervisor,
				db,
				bus,
				privilegeSession: priv,
				storage: ports.storage,
				cleaner,
				telemetry: ports.telemetry,
				updates,
				firmware: ports.firmware,
				env: {
					homeDir: join(sandboxDir, "home"),
					measureDiskSpace: () => ({
						freeBytes: 50 * GB,
						totalBytes: 100 * GB,
					}),
					checkNetworkOnline: async () => true,
				},
			});

			let capturedHash = "";
			let cancelledTriggered = false;
			bus.attachSink({
				jobUpdated: () => {},
				jobLogBatch: () => {},
				storageTreeDelta: () => {},
				telemetryTick: () => {},
				privilegeStateChanged: () => {},
				trashUpdated: () => {},
				oneTapProgress: (r) => {
					const unprivStep = r.steps.find((s) => s.id === "clean_safe_unpriv");
					if (unprivStep?.status !== "succeeded") {
						const latestHash = cleaner.getLatestPreview().previewHash;
						if (latestHash) capturedHash = latestHash;
					}
					if (unprivStep?.status === "succeeded" && !cancelledTriggered) {
						cancelledTriggered = true;
						void supervisor.cancelJob(r.jobId);
					}
				},
			});

			const job = overview.startOneTapOptimize(caps, { networkOnline: true });
			const rec = await waitForJobTerminal(db, job.jobId);

			expect(rec.status).toBe("cancelled");
			expect(capturedHash).not.toBe("");
			expect(existsSync(thumbFile)).toBe(false);
			expect(cleaner.getLatestPreview()).toEqual({
				items: [],
				previewHash: "",
			});
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
			let caught: unknown;
			try {
				cleaner.startApply(["thumbnails"], { expectedHash: capturedHash });
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("PreviewDrifted");
		});
	});
});
