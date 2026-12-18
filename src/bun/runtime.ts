/**
 * @file runtime.ts
 * @description Composition root (`BackendRuntime`) instantiating engine services, all six domain slices, and unified `PruneRequestHandlers`.
 * @architecture Central backend orchestrator in `src/bun/` bridging `src/bun/engine/`, `src/bun/domains/*`, and `src/bun/index.ts`.
 * @agent_note All domain slices are wired here; keep `shutdown()` commit-guard-aware so active mutations are not aborted mid-commit.
 */

import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	type CleanerEnvironment,
	type CleanerService,
	createCleanerHandlers,
	createCleanerSlice,
} from "#bun/domains/cleaner/index.ts";
import {
	createFirmwareDriversHandlers,
	createFirmwareDriversSlice,
	type FirmwareDriversEnvironment,
	type FirmwareDriversService,
} from "#bun/domains/firmware-drivers/index.ts";
import {
	createOverviewHandlers,
	createOverviewSlice,
	type OverviewEnvironment,
	type OverviewService,
} from "#bun/domains/overview/index.ts";
import {
	createStorageHandlers,
	createStorageSlice,
	type StorageService,
} from "#bun/domains/storage/index.ts";
import {
	createTelemetryHandlers,
	createTelemetrySlice,
	type TelemetryCadence,
	type TelemetryFs,
	type TelemetryService,
} from "#bun/domains/telemetry/index.ts";
import {
	createUpdatesHandlers,
	createUpdatesSlice,
	type UpdatesEnvironment,
	type UpdatesService,
} from "#bun/domains/updates/index.ts";
import {
	EngineEventBus,
	type EventBusSink,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	resolvePruneDataDir,
	TrashService,
} from "#bun/engine/index.ts";
import {
	checkNetworkOnline,
	probeSystemCapabilities,
} from "#bun/platform/distro.ts";
import { BunCommandRunner, type CommandRunner } from "#bun/platform/exec.ts";
import {
	getHelperInstallDigests,
	HELPER_INSTALLER_ARGV,
} from "#bun/platform/helper-assets.ts";
import { log, redactSensitiveText } from "#bun/platform/logger.ts";
import { ok, type RpcResult, toRpcError } from "#shared/errors.ts";
import type { PruneRequestHandlers } from "#shared/rpc.ts";
import type {
	DiagnosticsExportResult,
	SettingsDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";

const DEFAULT_RETENTION_PRUNE_INTERVAL_MS = 6 * 60 * 60 * 1000;

type WindowRpcMethod =
	| "getAppVersion"
	| "windowMinimize"
	| "windowToggleMaximize"
	| "windowIsMaximized"
	| "windowClose";

export type RuntimeRpcHandlers = Omit<PruneRequestHandlers, WindowRpcMethod>;

export interface BackendRuntimeDeps {
	dbPath?: string;
	dataDir?: string;
	db?: PruneDatabase;
	bus?: EngineEventBus;
	supervisor?: JobSupervisor;
	privilegeSession?: PrivilegeSessionManager;
	trashService?: TrashService;
	runner?: CommandRunner;
	probeCapabilities?: (runner: CommandRunner) => Promise<SystemCapabilities>;
	checkNetworkOnline?: () => Promise<boolean>;
	cleanerEnv?: CleanerEnvironment;
	updatesEnv?: UpdatesEnvironment;
	firmwareEnv?: FirmwareDriversEnvironment;
	overviewEnv?: OverviewEnvironment;
	telemetryFs?: TelemetryFs;
	startTelemetry?: boolean;
	onSettingsUpdated?: (settings: SettingsDto) => void;
	onCommitGuardChanged?: (active: boolean) => void;
	now?: () => number;
	retentionPruneIntervalMs?: number;
}

export interface ShutdownOptions {
	onCommitDeferred?: () => void;
	shouldAbortAfterCommit?: () => boolean;
}

async function guardRpc<T>(fn: () => T | Promise<T>): Promise<RpcResult<T>> {
	try {
		return ok(await fn());
	} catch (error) {
		return toRpcError(error);
	}
}

/**
 * Process-neutral backend composition root owning the engine core,
 * system capability state, all 6 domain slices, and non-window RPC handlers.
 */
export class BackendRuntime {
	readonly db: PruneDatabase;
	readonly bus: EngineEventBus;
	readonly supervisor: JobSupervisor;
	readonly privilegeSession: PrivilegeSessionManager;
	readonly trashService: TrashService;
	readonly storage: StorageService;
	readonly cleaner: CleanerService;
	readonly telemetry: TelemetryService;
	readonly updates: UpdatesService;
	readonly firmware: FirmwareDriversService;
	readonly overview: OverviewService;
	readonly rpcHandlers: RuntimeRpcHandlers;

	private readonly runner: CommandRunner;
	private readonly dataDir: string;
	private readonly probeCapabilities: (
		runner: CommandRunner,
	) => Promise<SystemCapabilities>;
	private readonly checkOnline: () => Promise<boolean>;
	private readonly onSettingsUpdated?: (settings: SettingsDto) => void;
	private readonly startTelemetryEnabled: boolean;
	private readonly now: () => number;
	private readonly retentionPruneIntervalMs: number;

	private _capabilities: SystemCapabilities;
	private preferredCadence: TelemetryCadence = "background";
	private retentionTimer: ReturnType<typeof setInterval> | undefined;
	private deferredShutdownActive = false;
	private shutdownInProgress = false;
	private abortedByReopen = false;
	private unsubscribeCommitGuard?: () => void;

	private constructor(init: {
		db: PruneDatabase;
		bus: EngineEventBus;
		supervisor: JobSupervisor;
		privilegeSession: PrivilegeSessionManager;
		trashService: TrashService;
		runner: CommandRunner;
		dataDir: string;
		capabilities: SystemCapabilities;
		probeCapabilities: (runner: CommandRunner) => Promise<SystemCapabilities>;
		checkOnline: () => Promise<boolean>;
		cleanerEnv?: CleanerEnvironment;
		updatesEnv?: UpdatesEnvironment;
		firmwareEnv?: FirmwareDriversEnvironment;
		overviewEnv?: OverviewEnvironment;
		telemetryFs?: TelemetryFs;
		startTelemetryEnabled: boolean;
		onSettingsUpdated?: (settings: SettingsDto) => void;
		onCommitGuardChanged?: (active: boolean) => void;
		now: () => number;
		retentionPruneIntervalMs: number;
	}) {
		this.db = init.db;
		this.bus = init.bus;
		this.supervisor = init.supervisor;
		this.privilegeSession = init.privilegeSession;
		this.trashService = init.trashService;
		this.runner = init.runner;
		this.dataDir = init.dataDir;
		this._capabilities = init.capabilities;
		this.probeCapabilities = init.probeCapabilities;
		this.checkOnline = init.checkOnline;
		this.startTelemetryEnabled = init.startTelemetryEnabled;
		this.onSettingsUpdated = init.onSettingsUpdated;
		this.now = init.now;
		this.retentionPruneIntervalMs = init.retentionPruneIntervalMs;

		const getCaps = () => this._capabilities;
		this.storage = createStorageSlice({
			supervisor: this.supervisor,
			db: this.db,
			bus: this.bus,
			privilegeSession: this.privilegeSession,
			trashService: this.trashService,
			getCapabilities: getCaps,
			runner: this.runner,
		});
		this.cleaner = createCleanerSlice({
			supervisor: this.supervisor,
			db: this.db,
			runner: this.runner,
			privilegeSession: this.privilegeSession,
			trashService: this.trashService,
			getCapabilities: getCaps,
			env: init.cleanerEnv,
		});
		this.telemetry = createTelemetrySlice({
			db: this.db,
			bus: this.bus,
			runner: this.runner,
			getCapabilities: getCaps,
			fs: init.telemetryFs,
			now: this.now,
		});
		this.updates = createUpdatesSlice({
			supervisor: this.supervisor,
			db: this.db,
			runner: this.runner,
			privilegeSession: this.privilegeSession,
			getCapabilities: getCaps,
			env: init.updatesEnv,
		});
		this.firmware = createFirmwareDriversSlice({
			supervisor: this.supervisor,
			db: this.db,
			runner: this.runner,
			privilegeSession: this.privilegeSession,
			getCapabilities: getCaps,
			env: init.firmwareEnv,
		});
		this.overview = createOverviewSlice({
			supervisor: this.supervisor,
			db: this.db,
			bus: this.bus,
			privilegeSession: this.privilegeSession,
			storage: this.storage,
			cleaner: this.cleaner,
			telemetry: this.telemetry,
			updates: this.updates,
			firmware: this.firmware,
			env: init.overviewEnv,
		});

		this.syncPrivilegeConfig();
		if (init.onCommitGuardChanged) {
			this.unsubscribeCommitGuard = this.supervisor.onCommitGuardChanged(
				init.onCommitGuardChanged,
			);
		}
		if (this.startTelemetryEnabled) {
			this.telemetry.start();
		}
		this.startRetentionTimer();

		this.rpcHandlers = this.buildRpcHandlers();
	}

	/** Creates, reconciles, probes capabilities, and initializes the backend runtime. */
	static async create(deps: BackendRuntimeDeps = {}): Promise<BackendRuntime> {
		const runner = deps.runner ?? new BunCommandRunner();
		const db = deps.db ?? new PruneDatabase(deps.dbPath);
		const bus = deps.bus ?? new EngineEventBus();
		const supervisor = deps.supervisor ?? new JobSupervisor(db, bus);
		const privilegeSession =
			deps.privilegeSession ?? new PrivilegeSessionManager(bus);
		const nowFn = deps.now ?? Date.now;
		const trashService =
			deps.trashService ?? new TrashService(db, bus, { now: nowFn });

		const reconciledJobs = supervisor.reconcileOnStartup();
		const reconciledTrash = trashService.reconcileOnStartup();
		if (
			reconciledJobs.interruptedJobs > 0 ||
			reconciledTrash.missingTrashItems > 0 ||
			reconciledTrash.recoveredTrashItems > 0 ||
			reconciledTrash.cleanedPartialStaging > 0
		) {
			log(
				"engine",
				"info",
				`Startup reconciliation: ${reconciledJobs.interruptedJobs} interrupted jobs, ${reconciledTrash.recoveredTrashItems} recovered trash, ${reconciledTrash.cleanedPartialStaging} cleaned partial staging, ${reconciledTrash.missingTrashItems} missing`,
			);
		}
		const startupNow = nowFn();
		trashService.purgeExpired(startupNow);
		db.pruneRetention(startupNow);

		const probeCapabilities = deps.probeCapabilities ?? probeSystemCapabilities;
		const capabilities = await probeCapabilities(runner);

		return new BackendRuntime({
			db,
			bus,
			supervisor,
			privilegeSession,
			trashService,
			runner,
			dataDir: deps.dataDir ?? resolvePruneDataDir(),
			capabilities,
			probeCapabilities,
			checkOnline: deps.checkNetworkOnline ?? checkNetworkOnline,
			cleanerEnv: deps.cleanerEnv,
			updatesEnv: deps.updatesEnv,
			firmwareEnv: deps.firmwareEnv,
			overviewEnv: deps.overviewEnv,
			telemetryFs: deps.telemetryFs,
			startTelemetryEnabled: deps.startTelemetry ?? true,
			onSettingsUpdated: deps.onSettingsUpdated,
			onCommitGuardChanged: deps.onCommitGuardChanged,
			now: nowFn,
			retentionPruneIntervalMs:
				deps.retentionPruneIntervalMs ?? DEFAULT_RETENTION_PRUNE_INTERVAL_MS,
		});
	}

	get capabilities(): SystemCapabilities {
		return this._capabilities;
	}

	get isDeferredShutdownActive(): boolean {
		return this.deferredShutdownActive;
	}

	/** Synchronizes `PrivilegeSessionManager` with current capabilities and persisted lease timeout. */
	syncPrivilegeConfig(): void {
		const settings = this.db.getSettings();
		this.privilegeSession.configure({
			helperInstalled: this._capabilities.hasHelperInstalled,
			helperPath: this._capabilities.helperPath,
			polkitAgentDetected: this._capabilities.hasPolkitAgent,
			leaseTimeout: settings.privilegeLeaseTimeout,
		});
	}

	/** Writes a redacted `0o600` diagnostics snapshot to the Prune data directory. */
	exportDiagnostics(): DiagnosticsExportResult {
		const exportedAt = this.now();
		mkdirSync(this.dataDir, { recursive: true, mode: 0o700 });
		const exportPath = join(
			this.dataDir,
			`prune-diagnostics-${exportedAt}.json`,
		);
		const payload = {
			exportedAt,
			capabilities: this._capabilities,
			settings: this.db.getSettings(),
			maintenance: this.db.getMaintenanceStats(),
			recentJobs: this.db.listJobs(50),
			recentHistory: this.db.getActionHistory(50).map((item) => ({
				...item,
				summary: redactSensitiveText(item.summary),
			})),
		};
		const serialized = `${JSON.stringify(payload, null, 2)}\n`;
		writeFileSync(exportPath, serialized, { mode: 0o600 });
		chmodSync(exportPath, 0o600);
		return {
			exportPath,
			bytesWritten: Buffer.byteLength(serialized, "utf8"),
			exportedAt,
		};
	}

	/** Attaches an optional event sink and restores non-hidden telemetry cadence. */
	onWindowShown(sink?: EventBusSink): void {
		if (this.deferredShutdownActive) {
			this.abortedByReopen = true;
		}
		if (sink !== undefined) {
			this.bus.attachSink(sink);
		}
		if (this.startTelemetryEnabled) {
			this.telemetry.start();
		}
		this.telemetry.setCadence(
			this.preferredCadence === "hidden" ? "background" : this.preferredCadence,
		);
	}

	/** Drops telemetry cadence to `hidden`, clears reopen-abort flag, and flushes/detaches the active webview sink. */
	onWindowHidden(): void {
		this.abortedByReopen = false;
		this.telemetry.setCadence("hidden");
		this.bus.flushAll();
		this.bus.attachSink(null);
	}

	private startRetentionTimer(): void {
		if (this.retentionTimer || this.retentionPruneIntervalMs <= 0) return;
		this.retentionTimer = setInterval(() => {
			try {
				const now = this.now();
				this.trashService.purgeExpired(now);
				this.db.pruneRetention(now);
			} catch (error) {
				log(
					"engine",
					"warn",
					`Periodic retention prune failed: ${error instanceof Error ? error.message : String(error)}`,
				);
			}
		}, this.retentionPruneIntervalMs);
		this.retentionTimer.unref?.();
	}

	private stopRetentionTimer(): void {
		if (this.retentionTimer) {
			clearInterval(this.retentionTimer);
			this.retentionTimer = undefined;
		}
	}

	/**
	 * Cancels immediate jobs, defers shutdown across any commit-guarded job,
	 * aborts if the window was reopened mid-commit, and otherwise locks and closes resources.
	 */
	async shutdown(opts?: ShutdownOptions): Promise<boolean> {
		if (this.shutdownInProgress) return false;
		this.shutdownInProgress = true;
		this.abortedByReopen = false;
		this.stopRetentionTimer();
		await this.telemetry.stop();
		await this.supervisor.cancelAllOnShutdown();

		if (this.supervisor.hasActiveCommitGuardedJob()) {
			this.deferredShutdownActive = true;
			opts?.onCommitDeferred?.();
			log(
				"main",
				"warn",
				"Window closed while commit-guarded job is active; deferring exit until commit completes.",
			);
			await this.supervisor.waitForCommitGuardedJobs();
			this.deferredShutdownActive = false;

			const shouldAbort = opts?.shouldAbortAfterCommit
				? opts.shouldAbortAfterCommit()
				: this.abortedByReopen;
			if (shouldAbort) {
				this.shutdownInProgress = false;
				this.abortedByReopen = false;
				if (this.startTelemetryEnabled) {
					this.telemetry.start();
				}
				this.startRetentionTimer();
				return false;
			}
			await this.supervisor.cancelAllOnShutdown();
		}

		await this.privilegeSession.lock({ force: true });
		await this.telemetry.stop();
		this.bus.flushAll();
		this.bus.attachSink(null);
		this.unsubscribeCommitGuard?.();
		this.unsubscribeCommitGuard = undefined;
		this.db.close();
		return true;
	}

	private buildRpcHandlers(): RuntimeRpcHandlers {
		const getCaps = () => this._capabilities;
		return {
			...createStorageHandlers(this.storage),
			...createCleanerHandlers(this.cleaner),
			...createTelemetryHandlers(this.telemetry, {
				onCadenceChanged: (cadence) => {
					this.preferredCadence = cadence;
				},
			}),
			...createUpdatesHandlers(this.updates),
			...createFirmwareDriversHandlers(this.firmware),
			...createOverviewHandlers(this.overview, getCaps),
			getSystemCapabilities: async ({ refresh } = {}) => {
				try {
					if (refresh) {
						this._capabilities = await this.probeCapabilities(this.runner);
						this.syncPrivilegeConfig();
					}
					return ok(this._capabilities);
				} catch (error) {
					return toRpcError(error);
				}
			},
			getNetworkStatus: async () => {
				try {
					const online = await this.checkOnline();
					this._capabilities = { ...this._capabilities, networkOnline: online };
					return ok({ online, checkedAt: this.now() });
				} catch (error) {
					return toRpcError(error);
				}
			},
			getSettings: () =>
				guardRpc(() => {
					const settings = this.db.getSettings();
					log("main", "info", "Webview RPC connected: getSettings()");
					return settings;
				}),
			updateSettings: async (patch) => {
				try {
					const next = this.db.updateSettings(patch);
					this.syncPrivilegeConfig();
					this.onSettingsUpdated?.(next);
					return ok(next);
				} catch (error) {
					return toRpcError(error);
				}
			},
			listJobs: (params) => guardRpc(() => this.db.listJobs(params?.limit)),
			getJob: ({ jobId }) => guardRpc(() => this.db.getJob(jobId)),
			getJobLogs: ({ jobId, afterSeq }) =>
				guardRpc(() => this.db.getJobLogs(jobId, afterSeq)),
			cancelJob: async ({ jobId }) => {
				try {
					return ok(await this.supervisor.cancelJob(jobId));
				} catch (error) {
					return toRpcError(error);
				}
			},
			listTrashItems: (params) =>
				guardRpc(() => this.db.listTrashItems(params?.includeResolved)),
			getActionHistory: (params) =>
				guardRpc(() => this.db.getActionHistory(params?.limit)),
			getDatabaseMaintenanceStats: () =>
				guardRpc(() => this.db.getMaintenanceStats()),
			compactDatabase: () =>
				guardRpc(() => {
					const now = this.now();
					this.trashService.purgeExpired(now);
					return this.db.compactDatabase(now);
				}),
			exportDiagnostics: async () => {
				try {
					return ok(this.exportDiagnostics());
				} catch (error) {
					return toRpcError(error);
				}
			},
			privilegeStatus: () => guardRpc(() => this.privilegeSession.getStatus()),
			getHelperInstallPlan: () =>
				guardRpc(() => ({
					argv: [...HELPER_INSTALLER_ARGV],
					assets: getHelperInstallDigests(),
				})),
			installPrivilegedHelper: async () => {
				try {
					const installRes = await this.privilegeSession.installHelper({
						isImmutableOs: this._capabilities.isImmutableOs,
						hasPkexec: this._capabilities.hasPkexec,
					});
					this._capabilities = await this.probeCapabilities(this.runner);
					this.syncPrivilegeConfig();
					return ok({
						installed: this._capabilities.hasHelperInstalled,
						updatedFiles: installRes.updatedFiles,
						capabilities: this._capabilities,
						privilegeStatus: this.privilegeSession.getStatus(),
					});
				} catch (error) {
					return toRpcError(error);
				}
			},
			lockPrivilegeSession: async () => {
				try {
					return ok(await this.privilegeSession.lock());
				} catch (error) {
					return toRpcError(error);
				}
			},
			restoreTrashItems: async ({ ids }) => {
				try {
					return ok(this.trashService.startRestore(this.supervisor, ids));
				} catch (error) {
					return toRpcError(error);
				}
			},
			purgeTrashItems: async ({ ids }) => {
				try {
					return ok(this.trashService.startPurge(this.supervisor, ids));
				} catch (error) {
					return toRpcError(error);
				}
			},
		};
	}
}
