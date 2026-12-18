/**
 * @file service.ts
 * @description Aggregates system health status and orchestrates Smart Scan and One-Tap Optimize workflows.
 * @architecture Overview domain service coordinating storage, cleaner, telemetry, updates, and firmware ports via `JobSupervisor`.
 * @agent_note One-Tap Optimize acquires a single `PrivilegeSessionManager` session for privileged steps and records per-step outcomes even on partial failure.
 */

import { statfsSync } from "node:fs";
import { homedir } from "node:os";
import { classifyDiskFreeSeverity } from "#bun/domains/telemetry/index.ts";
import type { OneTapUpdateEligibility } from "#bun/domains/updates/index.ts";
import {
	type EngineEventBus,
	isJobCancelled,
	type JobExecutionContext,
	type JobPrivilegeSession,
	type JobSupervisor,
	type PrivilegeSessionManager,
	type PruneDatabase,
} from "#bun/engine/index.ts";
import { checkNetworkOnline } from "#bun/platform/distro.ts";
import { AppError, isFatalPrivilegeOrCancelError } from "#shared/errors.ts";
import type {
	CleanupPreviewItem,
	CleanupPreviewResult,
	CleanupTargetId,
} from "#shared/schemas/cleaner.ts";
import type { FirmwareAndDriverReport } from "#shared/schemas/firmware.ts";
import type {
	OneTapOptimizeReport,
	OneTapStepId,
	OneTapStepRecord,
	OverviewSummary,
	SystemHealthStatus,
} from "#shared/schemas/overview.ts";
import type { StorageInsights } from "#shared/schemas/storage.ts";
import type {
	JobSubmitResult,
	PackageManagerId,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import type { TelemetrySnapshot } from "#shared/schemas/telemetry.ts";
import type {
	UpdateApplyResult,
	UpdateSummary,
} from "#shared/schemas/updates.ts";

/** Narrow storage slice port required by `OverviewService`. */
export interface OverviewStoragePort {
	getLatestInsights(
		rootPath?: string,
	): Pick<StorageInsights, "totalBytes"> | null;
}

/** Narrow cleaner slice port required by `OverviewService`. */
export interface OverviewCleanerPort {
	runPreviewNow(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<Pick<CleanupPreviewResult, "items">>;
	getOneTapSafeTargets(items?: CleanupPreviewItem[]): {
		privilegedIds: CleanupTargetId[];
		unprivilegedIds: CleanupTargetId[];
	};
	applyPrivilegedTargetsWithSession(
		ctx: JobExecutionContext,
		priv: JobPrivilegeSession<"session">,
		privTargets: CleanupTargetId[],
		opts?: {
			continueOnError?: boolean;
			recordHistory?: boolean;
			previewItems?: CleanupPreviewItem[];
		},
	): Promise<{
		applied: CleanupTargetId[];
		freedBytes: number;
		errors: Array<{ targetId: CleanupTargetId; error: unknown }>;
	}>;
	applyUnprivilegedTargets(
		ctx: JobExecutionContext,
		unprivTargets: CleanupTargetId[],
		opts?: {
			recordHistory?: boolean;
			previewItems?: CleanupPreviewItem[];
		},
	): {
		applied: CleanupTargetId[];
		freedBytes: number;
	};
}

/** Narrow telemetry slice port required by `OverviewService`. */
export interface OverviewTelemetryPort {
	getLatestSnapshot(
		refresh?: boolean,
		signal?: AbortSignal,
	): Promise<Pick<TelemetrySnapshot, "failedUnits">>;
}

/** Narrow updates slice port required by `OverviewService`. */
export interface OverviewUpdatesPort {
	probeSummary(
		refresh?: boolean,
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<UpdateSummary>;
	evaluateOneTapEligibility(
		summary: UpdateSummary,
		networkOnline: boolean,
	): OneTapUpdateEligibility;
	applyWithPrivilegedSession(
		ctx: JobExecutionContext,
		priv: JobPrivilegeSession<"session">,
		opts: {
			source: PackageManagerId;
			expectedCount?: number;
			previewDigest?: string;
		},
	): Promise<Pick<UpdateApplyResult, "upgradedCount">>;
}

/** Narrow firmware slice port required by `OverviewService`. */
export interface OverviewFirmwarePort {
	getCachedReport(): Pick<FirmwareAndDriverReport, "firmwareUpdates"> | null;
	probeReportNow(
		signal?: AbortSignal,
	): Promise<Pick<FirmwareAndDriverReport, "firmwareUpdates">>;
}

/** Injectable environment overrides for testing `OverviewService` without host probes. */
export interface OverviewEnvironment {
	homeDir?: string;
	measureDiskSpace?: (path: string) => {
		freeBytes: number;
		totalBytes: number;
	};
	checkNetworkOnline?: () => Promise<boolean>;
}

/** Dependencies required to construct `OverviewService`. */
export interface OverviewServiceDeps {
	supervisor: JobSupervisor;
	db: PruneDatabase;
	bus: EngineEventBus;
	privilegeSession: PrivilegeSessionManager;
	storage: OverviewStoragePort;
	cleaner: OverviewCleanerPort;
	telemetry: OverviewTelemetryPort;
	updates: OverviewUpdatesPort;
	firmware: OverviewFirmwarePort;
	env?: OverviewEnvironment;
}

interface OneTapExecutionPlan {
	updatePlan: OneTapUpdateEligibility;
	previewItems: CleanupPreviewItem[];
	safeTargets: {
		privilegedIds: CleanupTargetId[];
		unprivilegedIds: CleanupTargetId[];
	};
	willRunNative: boolean;
	willRunFlatpak: boolean;
	hasPrivilegedWork: boolean;
}

interface OneTapRunState {
	ctx: JobExecutionContext;
	startedAt: number;
	steps: OneTapStepRecord[];
	report: OneTapOptimizeReport;
	completedUnits: number;
	syncCountersAndEmit: (pct?: number) => void;
	markStep: (
		id: OneTapStepId,
		status: OneTapStepRecord["status"],
		extra?: Partial<
			Pick<OneTapStepRecord, "detail" | "bytesFreed" | "itemsAffected">
		>,
	) => void;
	advanceProgress: (units: number) => void;
	checkCancelled: () => void;
}

const ONE_TAP_STEP_WEIGHTS: Record<OneTapStepId, number> = {
	scan_diagnose: 0,
	update_native: 30,
	update_flatpak: 20,
	clean_safe_priv: 20,
	clean_safe_unpriv: 15,
	verify_health: 0,
};

const CLEANUP_STEP_SPECS: ReadonlyArray<{
	stepId: "clean_safe_priv" | "clean_safe_unpriv";
	targetKey: "privilegedIds" | "unprivilegedIds";
	weight: number;
	emptyDetail: string;
}> = [
	{
		stepId: "clean_safe_priv",
		targetKey: "privilegedIds",
		weight: ONE_TAP_STEP_WEIGHTS.clean_safe_priv,
		emptyDetail: "No system caches or old logs to clean",
	},
	{
		stepId: "clean_safe_unpriv",
		targetKey: "unprivilegedIds",
		weight: ONE_TAP_STEP_WEIGHTS.clean_safe_unpriv,
		emptyDetail: "Thumbnails & browser caches are already clean",
	},
];

function computeActiveWeightUnits(steps: readonly OneTapStepRecord[]): number {
	return steps.reduce(
		(sum, step) =>
			step.status === "skipped" ? sum : sum + ONE_TAP_STEP_WEIGHTS[step.id],
		0,
	);
}

function reconcilePostUpdateCleanupSteps(
	state: OneTapRunState,
	nextTargets: OneTapExecutionPlan["safeTargets"],
): void {
	let changed = false;
	for (const spec of CLEANUP_STEP_SPECS) {
		const step = state.steps.find((s) => s.id === spec.stepId);
		if (!step) continue;
		const hasTargets = nextTargets[spec.targetKey].length > 0;
		if (hasTargets && step.status === "skipped") {
			state.markStep(spec.stepId, "pending");
			changed = true;
		} else if (!hasTargets && step.status === "pending") {
			state.markStep(spec.stepId, "skipped", { detail: spec.emptyDetail });
			changed = true;
		}
	}
	if (changed) {
		state.advanceProgress(0);
	}
}

function throwIfAborted(
	signal: AbortSignal | undefined,
	message: string,
): void {
	if (signal?.aborted) {
		throw new AppError("Cancelled", message);
	}
}

function measureDiskSpace(path: string): {
	freeBytes: number;
	totalBytes: number;
} {
	try {
		const sfs = statfsSync(path);
		return {
			freeBytes: Number(sfs.bavail) * Number(sfs.bsize),
			totalBytes: Number(sfs.blocks) * Number(sfs.bsize),
		};
	} catch {
		return { freeBytes: 0, totalBytes: 0 };
	}
}

function createInitialOneTapSteps(): OneTapStepRecord[] {
	return [
		{ id: "scan_diagnose", label: "Scan & diagnose system", status: "pending" },
		{ id: "update_native", label: "Update system packages", status: "pending" },
		{ id: "update_flatpak", label: "Update Flatpak apps", status: "pending" },
		{
			id: "clean_safe_priv",
			label: "Clean system caches & logs",
			status: "pending",
		},
		{
			id: "clean_safe_unpriv",
			label: "Clean thumbnails & browser caches",
			status: "pending",
		},
		{ id: "verify_health", label: "Verify system health", status: "pending" },
	];
}

function classifyOverviewHealth(input: {
	diskFreeBytes: number;
	diskTotalBytes: number;
	hasSecurityUpdate: boolean;
	failedUnitsCount: number;
	rebootRequired: boolean;
	pendingUpdatesCount: number;
	firmwareUpdatesCount: number;
	safeReclaimableBytes: number;
}): { status: SystemHealthStatus; statusReason: string } {
	const diskSeverity = classifyDiskFreeSeverity(
		input.diskFreeBytes,
		input.diskTotalBytes,
	);
	const reasons: string[] = [];

	if (diskSeverity === "critical" || input.hasSecurityUpdate) {
		if (diskSeverity === "critical") {
			reasons.push("Critically low disk space (<5 GB)");
		}
		if (input.hasSecurityUpdate) {
			reasons.push("Security updates available");
		}
		return { status: "Action Needed", statusReason: reasons.join(" • ") };
	}

	if (diskSeverity === "warn") reasons.push("Low disk space");
	if (input.failedUnitsCount > 0) {
		reasons.push(`${input.failedUnitsCount} failed systemd unit(s)`);
	}
	if (input.rebootRequired) reasons.push("System reboot required");
	if (input.pendingUpdatesCount > 0) {
		reasons.push(`${input.pendingUpdatesCount} pending update(s)`);
	}
	if (input.firmwareUpdatesCount > 0) {
		reasons.push(`${input.firmwareUpdatesCount} firmware update(s)`);
	}
	if (input.safeReclaimableBytes > 1024 * 1024 * 1024) {
		reasons.push("Safe cleanup caches > 1 GB");
	}

	if (reasons.length > 0) {
		return { status: "Attention", statusReason: reasons.join(" • ") };
	}

	return {
		status: "Healthy",
		statusReason: "System is clean, updated, and within healthy margins",
	};
}

/** Coordinates Smart Scan diagnostics and One-Tap Optimization across sibling domain ports. */
/**
 * Coordinates cross-domain overview summaries, Smart Scan previews, and One-Tap Optimization jobs.
 */
export class OverviewService {
	private readonly supervisor: JobSupervisor;
	private readonly db: PruneDatabase;
	private readonly bus: EngineEventBus;
	private readonly privilegeSession: PrivilegeSessionManager;
	private readonly storage: OverviewStoragePort;
	private readonly cleaner: OverviewCleanerPort;
	private readonly telemetry: OverviewTelemetryPort;
	private readonly updates: OverviewUpdatesPort;
	private readonly firmware: OverviewFirmwarePort;
	private readonly env: OverviewEnvironment;

	constructor(deps: OverviewServiceDeps) {
		this.supervisor = deps.supervisor;
		this.db = deps.db;
		this.bus = deps.bus;
		this.privilegeSession = deps.privilegeSession;
		this.storage = deps.storage;
		this.cleaner = deps.cleaner;
		this.telemetry = deps.telemetry;
		this.updates = deps.updates;
		this.firmware = deps.firmware;
		this.env = deps.env ?? {};
	}

	/** Returns the latest persisted Smart Scan overview summary, or `null` if none exists. */
	getCachedOverview(): OverviewSummary | null {
		return this.db.getCachedOverview();
	}

	/** Returns the latest persisted One-Tap Optimization report, or `null` if none exists. */
	getLatestOneTapReport(): OneTapOptimizeReport | null {
		return this.db.getLatestOneTapReport();
	}

	private async collectAndSaveOverviewSummary(
		capabilities: SystemCapabilities,
		opts: {
			jobId: string;
			refreshUpdates: boolean;
			signal?: AbortSignal;
			ctx?: JobExecutionContext;
			onProbeProgressPct?: (pct: number) => void;
		},
	) {
		const start = Date.now();
		throwIfAborted(opts.signal, "Overview scan cancelled");
		opts.onProbeProgressPct?.(10);
		const homePath = this.env.homeDir ?? homedir();
		const diskProbe = this.env.measureDiskSpace ?? measureDiskSpace;
		const homeSpace = diskProbe(homePath);
		const rootSpace = diskProbe("/");
		const diskFreeBytes = rootSpace.freeBytes || homeSpace.freeBytes;
		const diskTotalBytes = rootSpace.totalBytes || homeSpace.totalBytes;

		const onProbeProgress = (message: string) => {
			opts.ctx?.log("meta", message);
		};
		onProbeProgress("Measuring disk usage (/ and ~)");

		const cachedFirmware = this.firmware.getCachedReport();
		let completedProbes = 0;
		const trackProbe = async <T>(promise: Promise<T>): Promise<T> => {
			try {
				return await promise;
			} finally {
				completedProbes += 1;
				if (!opts.signal?.aborted) {
					opts.onProbeProgressPct?.(10 + completedProbes * 20);
				}
			}
		};

		const [cleanPreview, telemetrySnap, updateSummary, fwReport] =
			await Promise.all([
				trackProbe(this.cleaner.runPreviewNow(opts.signal, onProbeProgress)),
				trackProbe(this.telemetry.getLatestSnapshot(true, opts.signal)),
				trackProbe(
					this.updates.probeSummary(
						opts.refreshUpdates,
						opts.signal,
						onProbeProgress,
					),
				),
				trackProbe(
					cachedFirmware
						? Promise.resolve(cachedFirmware)
						: this.firmware.probeReportNow(opts.signal),
				),
			]);
		throwIfAborted(opts.signal, "Overview scan cancelled");
		opts.onProbeProgressPct?.(95);

		const safeReclaimableBytes = cleanPreview.items
			.filter((i) => i.tier === "safe" && i.defaultChecked)
			.reduce((sum, i) => sum + i.estimatedBytes, 0);

		const pendingUpdatesCount = updateSummary.items.length;
		const failedUnitsCount = telemetrySnap.failedUnits.length;
		const firmwareUpdatesCount = fwReport?.firmwareUpdates.length ?? 0;
		const rebootRequired = updateSummary.rebootRequired;
		const hasSecurityUpdate = updateSummary.items.some((u) =>
			u.tags.includes("security"),
		);

		const cachedHomeInsights = this.storage.getLatestInsights(homePath);
		if (cachedHomeInsights && opts.ctx) {
			opts.ctx.log(
				"meta",
				`Last home storage snapshot: ${cachedHomeInsights.totalBytes} bytes`,
			);
		}

		const { status, statusReason } = classifyOverviewHealth({
			diskFreeBytes,
			diskTotalBytes,
			hasSecurityUpdate,
			failedUnitsCount,
			rebootRequired,
			pendingUpdatesCount,
			firmwareUpdatesCount,
			safeReclaimableBytes,
		});

		const now = Date.now();
		const summary: OverviewSummary = {
			status,
			statusReason,
			safeReclaimableBytes,
			pendingUpdatesCount,
			diskFreeBytes,
			diskTotalBytes,
			failedUnitsCount,
			firmwareUpdatesCount,
			rebootRequired,
			snapshotConfigured: capabilities.snapshotTools.length > 0,
			scannedAt: now,
			inspector: {
				paths: [homePath, "/"],
				argv: ["overview-smart-scan"],
				accountingBasis: "allocated",
				timestamp: now,
				jobId: opts.jobId,
			},
		};

		throwIfAborted(opts.signal, "Overview scan cancelled");
		this.db.saveScanSnapshot(
			"smart-scan",
			"system",
			summary,
			diskTotalBytes,
			safeReclaimableBytes,
			now - start,
			now,
		);

		return { summary, cleanPreview, updateSummary };
	}

	/** Submits a read-only Smart Scan job that aggregates sibling domain probes into an `OverviewSummary`. */
	startSmartScan(capabilities: SystemCapabilities): JobSubmitResult {
		return this.supervisor.submit({
			domain: "overview",
			kind: "smart_scan",
			lane: "probe",
			lockScope: "pkg-db",
			dedupeKey: "overview:smart_scan",
			argvPreview: ["smart-scan", capabilities.distroId],
			run: async (ctx) => {
				ctx.setPhase("preparing", "immediate");
				ctx.log("meta", `Starting Smart Scan on ${capabilities.distroName}`);

				const { summary } = await this.collectAndSaveOverviewSummary(
					capabilities,
					{
						jobId: ctx.jobId,
						refreshUpdates: false,
						signal: ctx.signal,
						ctx,
						onProbeProgressPct: (pct) => ctx.setProgress(pct),
					},
				);

				ctx.log(
					"meta",
					`Smart Scan status=${summary.status} (${summary.statusReason})`,
				);
				ctx.setProgress(100);
			},
		});
	}

	private createOneTapRunState(
		ctx: JobExecutionContext,
		startedAt: number,
	): OneTapRunState {
		const steps = createInitialOneTapSteps();
		const report: OneTapOptimizeReport = {
			jobId: ctx.jobId,
			phase: "scanning",
			progressPct: 0,
			currentStepId: "scan_diagnose",
			steps,
			updatedPackagesCount: 0,
			freedBytes: 0,
			skippedCount: 0,
			failedCount: 0,
			noOp: false,
			startedAt,
		};

		const findStep = (id: OneTapStepId): OneTapStepRecord => {
			const found = steps.find((s) => s.id === id);
			if (!found) {
				throw new AppError("InternalError", `Unknown step '${id}'`);
			}
			return found;
		};

		const state: OneTapRunState = {
			ctx,
			startedAt,
			steps,
			report,
			completedUnits: 0,
			syncCountersAndEmit: (pct?: number) => {
				if (pct !== undefined) {
					report.progressPct = Math.max(0, Math.min(100, Math.round(pct)));
					ctx.setProgress(report.progressPct);
				}
				report.skippedCount = steps.filter(
					(s) => s.status === "skipped",
				).length;
				report.failedCount = steps.filter((s) => s.status === "failed").length;
				this.bus.publishOneTapProgress({
					...report,
					steps: steps.map((s) => ({ ...s })),
				});
			},
			markStep: (id, status, extra = {}) => {
				const step = findStep(id);
				step.status = status;
				if (extra.detail !== undefined) {
					step.detail = extra.detail;
				} else if (status === "pending") {
					step.detail = undefined;
				}
				if (extra.bytesFreed !== undefined) step.bytesFreed = extra.bytesFreed;
				if (extra.itemsAffected !== undefined) {
					step.itemsAffected = extra.itemsAffected;
				}
				if (status === "running") {
					report.currentStepId = id;
				}
			},
			advanceProgress: (units: number) => {
				state.completedUnits += units;
				const activeWeightUnits = computeActiveWeightUnits(steps);
				const pct =
					activeWeightUnits === 0
						? 90
						: 15 + Math.round((state.completedUnits / activeWeightUnits) * 77);
				state.syncCountersAndEmit(Math.max(report.progressPct, pct));
			},
			checkCancelled: () => {
				throwIfAborted(ctx.signal, "One-tap optimization cancelled");
			},
		};

		return state;
	}

	private async runScanAndPlanStep(
		state: OneTapRunState,
		capabilities: SystemCapabilities,
		networkOnlineOpt?: boolean,
	): Promise<OneTapExecutionPlan> {
		state.ctx.setPhase("preparing", "immediate");
		state.markStep("scan_diagnose", "running", {
			detail: "Checking updates, caches, and health",
		});
		state.syncCountersAndEmit(4);

		const checkOnline = this.env.checkNetworkOnline ?? checkNetworkOnline;
		const online = networkOnlineOpt ?? (await checkOnline());

		const scanRes = await this.collectAndSaveOverviewSummary(capabilities, {
			jobId: state.ctx.jobId,
			refreshUpdates: online,
			signal: state.ctx.signal,
			ctx: state.ctx,
		});
		state.checkCancelled();

		const updatePlan = this.updates.evaluateOneTapEligibility(
			scanRes.updateSummary,
			online,
		);
		const previewItems = scanRes.cleanPreview.items;
		const safeTargets = this.cleaner.getOneTapSafeTargets(previewItems);

		state.markStep("scan_diagnose", "succeeded", {
			detail: `${scanRes.summary.status} · ${scanRes.updateSummary.items.length} updates`,
		});
		state.report.phase = "optimizing";

		if (!updatePlan.native.eligible) {
			state.markStep("update_native", "skipped", {
				detail:
					updatePlan.native.skipReason ?? "All system packages are up to date",
			});
		}
		if (!updatePlan.flatpak.eligible) {
			state.markStep("update_flatpak", "skipped", {
				detail: updatePlan.flatpak.skipReason ?? "All Flatpak apps are current",
			});
		}
		for (const spec of CLEANUP_STEP_SPECS) {
			if (safeTargets[spec.targetKey].length === 0) {
				state.markStep(spec.stepId, "skipped", { detail: spec.emptyDetail });
			}
		}

		const willRunNative = updatePlan.native.eligible;
		const willRunFlatpak = updatePlan.flatpak.eligible;
		const willRunPrivClean = safeTargets.privilegedIds.length > 0;
		const needsPrivilege = willRunNative || willRunFlatpak || willRunPrivClean;

		if (needsPrivilege && !capabilities.hasHelperInstalled) {
			if (willRunNative) {
				state.markStep("update_native", "skipped", {
					detail: "Skipped — privileged helper not installed",
				});
			}
			if (willRunFlatpak) {
				state.markStep("update_flatpak", "skipped", {
					detail: "Skipped — privileged helper not installed",
				});
			}
			if (willRunPrivClean) {
				state.markStep("clean_safe_priv", "skipped", {
					detail: "Skipped — privileged helper not installed",
				});
			}
		}

		state.syncCountersAndEmit(
			computeActiveWeightUnits(state.steps) === 0 ? 75 : 15,
		);

		return {
			updatePlan,
			previewItems,
			safeTargets,
			willRunNative,
			willRunFlatpak,
			hasPrivilegedWork: capabilities.hasHelperInstalled && needsPrivilege,
		};
	}

	private async runOneTapUpdateStep(
		state: OneTapRunState,
		priv: JobPrivilegeSession<"session">,
		spec: {
			stepId: "update_native" | "update_flatpak";
			source: PackageManagerId;
			count: number;
			digest?: string;
			weight: number;
			noun: string;
		},
	): Promise<boolean> {
		state.checkCancelled();
		state.markStep(spec.stepId, "running", {
			detail: `Updating ${spec.count} ${spec.noun}`,
		});
		state.syncCountersAndEmit();

		try {
			const res = await this.updates.applyWithPrivilegedSession(
				state.ctx,
				priv,
				{
					source: spec.source,
					expectedCount: spec.count,
					previewDigest: spec.digest,
				},
			);
			state.report.updatedPackagesCount += res.upgradedCount;
			state.markStep(spec.stepId, "succeeded", {
				detail: `Updated ${res.upgradedCount} ${spec.noun}`,
				itemsAffected: res.upgradedCount,
			});
			return true;
		} catch (err) {
			if (isFatalPrivilegeOrCancelError(err)) throw err;
			state.markStep(spec.stepId, "failed", {
				detail: err instanceof Error ? err.message : String(err),
			});
			return false;
		} finally {
			state.advanceProgress(spec.weight);
		}
	}

	private async runPrivilegedCleanupStep(
		state: OneTapRunState,
		priv: JobPrivilegeSession<"session">,
		privilegedIds: CleanupTargetId[],
		previewItems: CleanupPreviewItem[],
	): Promise<void> {
		state.checkCancelled();
		state.markStep("clean_safe_priv", "running", {
			detail: `Cleaning ${privilegedIds.length} system target(s)`,
		});
		state.syncCountersAndEmit();

		try {
			const res = await this.cleaner.applyPrivilegedTargetsWithSession(
				state.ctx,
				priv,
				privilegedIds,
				{
					continueOnError: true,
					recordHistory: true,
					previewItems,
				},
			);
			state.report.freedBytes += res.freedBytes;
			if (res.errors.length > 0 && res.applied.length === 0) {
				const firstErr = res.errors[0]?.error;
				state.markStep("clean_safe_priv", "failed", {
					detail:
						firstErr instanceof Error ? firstErr.message : String(firstErr),
				});
			} else {
				state.markStep("clean_safe_priv", "succeeded", {
					detail:
						res.errors.length > 0
							? `Cleaned ${res.applied.length} target(s), ${res.errors.length} skipped`
							: `Cleaned ${res.applied.length} system target(s)`,
					bytesFreed: res.freedBytes,
					itemsAffected: res.applied.length,
				});
			}
		} catch (err) {
			if (isFatalPrivilegeOrCancelError(err)) throw err;
			state.markStep("clean_safe_priv", "failed", {
				detail: err instanceof Error ? err.message : String(err),
			});
		} finally {
			state.advanceProgress(ONE_TAP_STEP_WEIGHTS.clean_safe_priv);
		}
	}

	private async runPrivilegedOptimizationPhase(
		state: OneTapRunState,
		priv: JobPrivilegeSession<"session">,
		plan: OneTapExecutionPlan,
	): Promise<{
		safeTargets: OneTapExecutionPlan["safeTargets"];
		previewItems: CleanupPreviewItem[];
	}> {
		let anyUpdateApplied = false;

		if (plan.willRunNative && plan.updatePlan.native.source) {
			const applied = await this.runOneTapUpdateStep(state, priv, {
				stepId: "update_native",
				source: plan.updatePlan.native.source,
				count: plan.updatePlan.native.count,
				digest: plan.updatePlan.native.digest,
				weight: ONE_TAP_STEP_WEIGHTS.update_native,
				noun: `${plan.updatePlan.native.source} package(s)`,
			});
			anyUpdateApplied ||= applied;
		}

		if (plan.willRunFlatpak) {
			const applied = await this.runOneTapUpdateStep(state, priv, {
				stepId: "update_flatpak",
				source: "flatpak",
				count: plan.updatePlan.flatpak.count,
				digest: plan.updatePlan.flatpak.digest,
				weight: ONE_TAP_STEP_WEIGHTS.update_flatpak,
				noun: "Flatpak app(s)",
			});
			anyUpdateApplied ||= applied;
		}

		// Refresh cleaner preview after package updates so caches/runtimes don't hit PreviewDrifted.
		let safeTargets = plan.safeTargets;
		let previewItems = plan.previewItems;
		if (anyUpdateApplied) {
			state.checkCancelled();
			const freshPreview = await this.cleaner.runPreviewNow(
				state.ctx.signal,
				(msg) => state.ctx.log("meta", msg),
			);
			previewItems = freshPreview.items;
			safeTargets = this.cleaner.getOneTapSafeTargets(previewItems);
			reconcilePostUpdateCleanupSteps(state, safeTargets);
		}

		if (safeTargets.privilegedIds.length > 0) {
			await this.runPrivilegedCleanupStep(
				state,
				priv,
				safeTargets.privilegedIds,
				previewItems,
			);
		}

		return { safeTargets, previewItems };
	}

	private runUnprivilegedCleanupStep(
		state: OneTapRunState,
		unprivilegedIds: CleanupTargetId[],
		previewItems: CleanupPreviewItem[],
	): void {
		state.checkCancelled();
		if (unprivilegedIds.length === 0) return;

		state.markStep("clean_safe_unpriv", "running", {
			detail: "Clearing thumbnails & closed browser caches",
		});
		state.syncCountersAndEmit();

		const unprivRes = this.cleaner.applyUnprivilegedTargets(
			state.ctx,
			unprivilegedIds,
			{ recordHistory: true, previewItems },
		);
		state.report.freedBytes += unprivRes.freedBytes;
		state.markStep("clean_safe_unpriv", "succeeded", {
			detail: `Cleaned ${unprivRes.applied.length} cache group(s)`,
			bytesFreed: unprivRes.freedBytes,
			itemsAffected: unprivRes.applied.length,
		});
		state.advanceProgress(ONE_TAP_STEP_WEIGHTS.clean_safe_unpriv);
	}

	private async runVerifyHealthStep(
		state: OneTapRunState,
		capabilities: SystemCapabilities,
	): Promise<void> {
		state.checkCancelled();
		state.ctx.setPhase("verifying", "immediate");
		state.markStep("verify_health", "running", {
			detail: "Refreshing system health summary",
		});
		state.syncCountersAndEmit(95);

		const finalScan = await this.collectAndSaveOverviewSummary(capabilities, {
			jobId: state.ctx.jobId,
			refreshUpdates: false,
			signal: state.ctx.signal,
			ctx: state.ctx,
		});

		state.markStep("verify_health", "succeeded", {
			detail: `System status: ${finalScan.summary.status}`,
		});
	}

	private finalizeOneTapSuccess(state: OneTapRunState): void {
		const { report, steps, startedAt, ctx } = state;
		report.noOp =
			report.updatedPackagesCount === 0 &&
			report.freedBytes === 0 &&
			steps.every(
				(s) =>
					s.id === "scan_diagnose" ||
					s.id === "verify_health" ||
					s.status === "skipped",
			);
		report.phase = "completed";
		report.currentStepId = null;
		report.finishedAt = Date.now();

		state.syncCountersAndEmit(100);
		this.db.saveScanSnapshot(
			"one-tap-report",
			"system",
			report,
			0,
			report.freedBytes,
			report.finishedAt - startedAt,
			report.finishedAt,
		);

		ctx.log(
			"meta",
			`One-Tap Optimization complete: updated=${report.updatedPackagesCount}, freed=${report.freedBytes}, skipped=${report.skippedCount}, failed=${report.failedCount}`,
		);
	}

	private finalizeOneTapFailure(state: OneTapRunState, err: unknown): void {
		const { report, steps, startedAt, ctx } = state;
		const cancelled = isJobCancelled(ctx, err);

		for (const step of steps) {
			if (step.status === "running") {
				step.status = cancelled ? "cancelled" : "failed";
				if (!cancelled && err instanceof Error) {
					step.detail = err.message;
				}
			} else if (step.status === "pending") {
				step.status = "cancelled";
			}
		}

		report.phase = cancelled ? "cancelled" : "failed";
		report.currentStepId = null;
		report.finishedAt = Date.now();
		if (err instanceof AppError) {
			report.errorCode = err.code;
			report.errorMessage = err.message;
		} else if (err instanceof Error) {
			report.errorCode = "InternalError";
			report.errorMessage = err.message;
		}

		state.syncCountersAndEmit();
		this.db.saveScanSnapshot(
			"one-tap-report",
			"system",
			report,
			0,
			report.freedBytes,
			report.finishedAt - startedAt,
			report.finishedAt,
		);
	}

	/** Submits a One-Tap Optimization job orchestrating scan, single-session updates/cleanup, and health verification. */
	startOneTapOptimize(
		capabilities: SystemCapabilities,
		opts: { networkOnline?: boolean } = {},
	): JobSubmitResult {
		return this.supervisor.submit({
			domain: "overview",
			kind: "one_tap_optimize",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "overview:one_tap_optimize",
			argvPreview: ["prune-one-tap-optimize", capabilities.distroId],
			run: async (ctx) => {
				const state = this.createOneTapRunState(ctx, Date.now());
				try {
					const plan = await this.runScanAndPlanStep(
						state,
						capabilities,
						opts.networkOnline,
					);
					let safeTargets = plan.safeTargets;
					let previewItems = plan.previewItems;

					if (plan.hasPrivilegedWork) {
						await this.privilegeSession.runJobTask(
							"session",
							ctx,
							async (priv) => {
								const phaseRes = await this.runPrivilegedOptimizationPhase(
									state,
									priv,
									plan,
								);
								safeTargets = phaseRes.safeTargets;
								previewItems = phaseRes.previewItems;
							},
						);
					}

					this.runUnprivilegedCleanupStep(
						state,
						safeTargets.unprivilegedIds,
						previewItems,
					);
					await this.runVerifyHealthStep(state, capabilities);
					this.finalizeOneTapSuccess(state);
				} catch (err) {
					this.finalizeOneTapFailure(state, err);
					throw err;
				}
			},
		});
	}
}
