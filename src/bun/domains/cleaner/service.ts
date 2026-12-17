import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import type {
	JobExecutionContext,
	JobPrivilegeSession,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	TrashService,
} from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import { AppError, isFatalPrivilegeOrCancelError } from "#shared/errors.ts";
import type {
	CleanupPreviewItem,
	CleanupPreviewResult,
	CleanupReport,
	CleanupTargetId,
} from "#shared/schemas/cleaner.ts";
import type {
	JobSubmitResult,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import {
	detectRunningBrowsers,
	getBrowserDefinitions,
} from "./adapters/browser-locks";
import {
	cleanDirectoryContentsUnprivileged,
	collectCleanerPreview,
	createDefaultCleanerEnv,
	measureDirTree,
} from "./adapters/targets";
import type { CleanerEnvironment } from "./types";

const CLEANER_PREVIEW_SNAPSHOT_KIND = "cleaner-preview";
const CLEANER_PREVIEW_SNAPSHOT_ROOT = "system";

function dedupeTargetIds(
	targetIds: readonly CleanupTargetId[],
): CleanupTargetId[] {
	return [...new Set(targetIds)];
}

/**
 * Selects safe one-tap cleanup targets split into privileged and unprivileged IDs
 * based on preview state and host capabilities.
 */
export function planSafeTargets(
	items: CleanupPreviewItem[],
	caps: SystemCapabilities,
): {
	privilegedIds: CleanupTargetId[];
	unprivilegedIds: CleanupTargetId[];
} {
	const privilegedIds: CleanupTargetId[] = [];
	const unprivilegedIds: CleanupTargetId[] = [];

	for (const item of items) {
		if (item.tier !== "safe" || !item.defaultChecked) continue;
		if (item.id === "flatpak_unused") {
			if ((item.expectedRuntimes?.length ?? 0) === 0) continue;
		} else if (item.id === "pkg_cache_old") {
			if (caps.isImmutableOs || item.estimatedBytes <= 0) continue;
		} else if (item.id === "journal_vacuum") {
			if (!caps.hasJournalctl || item.estimatedBytes <= 0) continue;
		} else if (item.id === "browser_caches") {
			if ((item.candidatePaths?.length ?? 0) === 0 || item.itemCount <= 0) {
				continue;
			}
		} else if (item.itemCount <= 0 && item.estimatedBytes <= 0) {
			continue;
		}

		if (item.requiresPrivilege) {
			privilegedIds.push(item.id);
		} else {
			unprivilegedIds.push(item.id);
		}
	}

	return { privilegedIds, unprivilegedIds };
}

export class CleanerService {
	private readonly supervisor: JobSupervisor;
	private readonly db: PruneDatabase;
	private readonly runner: CommandRunner;
	private readonly privilegeSession: PrivilegeSessionManager;
	private readonly trashService: TrashService;
	private readonly getCapabilities: () => SystemCapabilities;
	private readonly env: CleanerEnvironment;

	private lastPreview: CleanupPreviewItem[] = [];
	private lastPreviewHash = "";
	private previewSeq = 0;
	private latestCommittedPreviewSeq = 0;

	constructor(deps: {
		supervisor: JobSupervisor;
		db: PruneDatabase;
		runner: CommandRunner;
		privilegeSession: PrivilegeSessionManager;
		trashService: TrashService;
		getCapabilities: () => SystemCapabilities;
		env?: CleanerEnvironment;
	}) {
		this.supervisor = deps.supervisor;
		this.db = deps.db;
		this.runner = deps.runner;
		this.privilegeSession = deps.privilegeSession;
		this.trashService = deps.trashService;
		this.getCapabilities = deps.getCapabilities;
		this.env = deps.env ?? createDefaultCleanerEnv();
	}

	async runPreviewNow(
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<CleanupPreviewResult> {
		if (signal?.aborted) {
			throw new AppError("Cancelled", "Cleanup preview cancelled");
		}
		const seq = ++this.previewSeq;
		const startedAt = Date.now();
		const activeTrash = this.db.listTrashItems(false);
		const activeTrashBytes = activeTrash.reduce((s, i) => s + i.sizeBytes, 0);
		const items = await collectCleanerPreview({
			env: this.env,
			runner: this.runner,
			capabilities: this.getCapabilities(),
			activeTrashBytes,
			activeTrashCount: activeTrash.length,
			signal,
			onProgress,
		});
		if (signal?.aborted) {
			throw new AppError("Cancelled", "Cleanup preview cancelled");
		}
		const previewHash = createHash("sha256")
			.update(
				JSON.stringify(
					items.map((i) => ({
						id: i.id,
						count: i.itemCount,
						bytes: i.estimatedBytes,
					})),
				),
			)
			.digest("hex");
		const result: CleanupPreviewResult = { items, previewHash };
		if (seq > this.latestCommittedPreviewSeq) {
			this.latestCommittedPreviewSeq = seq;
			this.lastPreview = items;
			this.lastPreviewHash = previewHash;
			const reclaimableBytes = items.reduce((s, i) => s + i.estimatedBytes, 0);
			this.db.saveScanSnapshot(
				CLEANER_PREVIEW_SNAPSHOT_KIND,
				CLEANER_PREVIEW_SNAPSHOT_ROOT,
				result,
				0,
				reclaimableBytes,
				Date.now() - startedAt,
			);
		}
		return result;
	}

	getLatestPreview(): CleanupPreviewResult {
		if (!this.lastPreviewHash) {
			const cached = this.db.getLatestScanSnapshot<CleanupPreviewResult>(
				CLEANER_PREVIEW_SNAPSHOT_KIND,
				CLEANER_PREVIEW_SNAPSHOT_ROOT,
			);
			if (
				cached &&
				Array.isArray(cached.items) &&
				typeof cached.previewHash === "string"
			) {
				this.lastPreview = cached.items;
				this.lastPreviewHash = cached.previewHash;
			}
		}
		return { items: this.lastPreview, previewHash: this.lastPreviewHash };
	}

	startPreview(): JobSubmitResult {
		return this.supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_preview",
			lane: "probe",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:preview",
			argvPreview: ["cleaner-dry-run-preview"],
			run: async (ctx) => {
				ctx.setPhase("preparing", "immediate");
				const res = await this.runPreviewNow(ctx.signal);
				ctx.log(
					"meta",
					`Cleaner preview ready: ${res.items.length} targets, hash=${res.previewHash.slice(0, 12)}`,
				);
				ctx.setProgress(100);
			},
		});
	}

	/** Plans safe one-tap cleanup targets split by privilege requirement. */
	planSafeTargets(
		items: CleanupPreviewItem[] = this.getLatestPreview().items,
	): {
		privilegedIds: CleanupTargetId[];
		unprivilegedIds: CleanupTargetId[];
	} {
		return planSafeTargets(items, this.getCapabilities());
	}

	getOneTapSafeTargets(
		items: CleanupPreviewItem[] = this.getLatestPreview().items,
	): {
		privilegedIds: CleanupTargetId[];
		unprivilegedIds: CleanupTargetId[];
	} {
		return this.planSafeTargets(items);
	}

	/** Applies privileged cleanup targets using an active job-bound privilege session. */
	async applyPrivilegedTargetsWithSession(
		ctx: JobExecutionContext,
		priv: JobPrivilegeSession<"session">,
		privTargets: CleanupTargetId[],
		opts: {
			continueOnError?: boolean;
			recordHistory?: boolean;
			previewItems?: CleanupPreviewItem[];
		} = {},
	): Promise<{
		applied: CleanupTargetId[];
		freedBytes: number;
		errors: Array<{ targetId: CleanupTargetId; error: unknown }>;
	}> {
		const caps = this.getCapabilities();
		const uniquePrivTargets = dedupeTargetIds(privTargets);
		const previewItems = opts.previewItems ?? this.getLatestPreview().items;
		const latestMap = new Map(previewItems.map((p) => [p.id, p]));
		const applied: CleanupTargetId[] = [];
		const errors: Array<{ targetId: CleanupTargetId; error: unknown }> = [];
		let freedBytes = 0;

		for (const pid of uniquePrivTargets) {
			if (ctx.signal.aborted) {
				throw new AppError("Cancelled", "Cleanup cancelled");
			}
			const preview = latestMap.get(pid);
			if (!preview) continue;

			try {
				const result = await this.executePrivilegedTarget(
					ctx,
					priv,
					pid,
					preview,
					caps,
				);
				if (result.applied) {
					applied.push(pid);
					freedBytes += result.freedBytes;
				}
			} catch (err) {
				if (!opts.continueOnError || isFatalPrivilegeOrCancelError(err)) {
					throw err;
				}
				errors.push({ targetId: pid, error: err });
				ctx.log(
					"stderr",
					`Skipped ${pid}: ${err instanceof Error ? err.message : String(err)}`,
				);
			}
		}

		if (opts.recordHistory && applied.length > 0) {
			this.recordCleanupHistory(
				ctx,
				applied,
				freedBytes,
				0,
				errors.length > 0 ? "failed" : "succeeded",
			);
		}

		return { applied, freedBytes, errors };
	}

	private async executePrivilegedTarget(
		ctx: JobExecutionContext,
		priv: JobPrivilegeSession<"session">,
		pid: CleanupTargetId,
		preview: CleanupPreviewItem,
		caps: SystemCapabilities,
	): Promise<{ applied: boolean; freedBytes: number }> {
		if (pid === "journal_vacuum") {
			ctx.log("meta", "Vacuuming systemd journal (keeping 7d)");
			await priv.execute({
				action: "journal_vacuum",
				params: { retention: "7d" },
			});
			return { applied: true, freedBytes: preview.estimatedBytes };
		}

		if (pid === "pkg_cache_old") {
			const mgr = caps.packageManagers.find(
				(m) => m === "dnf" || m === "apt" || m === "pacman" || m === "zypper",
			);
			if (!mgr) return { applied: false, freedBytes: 0 };
			ctx.log("meta", `Cleaning old ${mgr} package cache`);
			await priv.execute({
				action: "pkg_clean_cache",
				params: { manager: mgr, mode: "old" },
			});
			return { applied: true, freedBytes: preview.estimatedBytes };
		}

		if (pid === "flatpak_unused") {
			const expectedRuntimes = preview.expectedRuntimes;
			if (!expectedRuntimes || expectedRuntimes.length === 0) {
				return { applied: false, freedBytes: 0 };
			}
			ctx.log(
				"meta",
				`Removing ${expectedRuntimes.length} unused Flatpak runtime(s)`,
			);
			await priv.execute({
				action: "flatpak_unused_system",
				params: { expected_runtimes: expectedRuntimes },
			});
			return { applied: true, freedBytes: 0 };
		}

		if (pid === "pkg_orphans") {
			const expectedPackages = preview.expectedPackages;
			if (!expectedPackages || expectedPackages.length === 0) {
				return { applied: false, freedBytes: 0 };
			}
			const mgr = caps.packageManagers.find(
				(m) => m === "dnf" || m === "apt" || m === "pacman",
			);
			if (!mgr) return { applied: false, freedBytes: 0 };
			await priv.execute({
				action: "pkg_remove_orphans",
				params: {
					manager: mgr,
					expected_packages: expectedPackages,
				},
			});
			return { applied: true, freedBytes: 0 };
		}

		if (
			pid === "coredumps" &&
			preview.expectedCount !== undefined &&
			preview.expectedCount > 0
		) {
			await priv.execute({
				action: "coredump_clean",
				params: {
					expected_count: preview.expectedCount,
					preview_digest: preview.previewDigest,
				},
			});
			return { applied: true, freedBytes: preview.estimatedBytes };
		}

		return { applied: false, freedBytes: 0 };
	}

	applyUnprivilegedTargets(
		ctx: JobExecutionContext,
		unprivTargets: CleanupTargetId[],
		opts: {
			confirmLargeCrossFs?: boolean;
			recordHistory?: boolean;
			previewItems?: CleanupPreviewItem[];
		} = {},
	): {
		applied: CleanupTargetId[];
		freedBytes: number;
		stagedCount: number;
	} {
		const uniqueUnprivTargets = dedupeTargetIds(unprivTargets);
		const previewItems = opts.previewItems ?? this.getLatestPreview().items;
		const latestMap = new Map(previewItems.map((p) => [p.id, p]));
		const applied: CleanupTargetId[] = [];
		let freedBytes = 0;
		let stagedCount = 0;

		if (uniqueUnprivTargets.length > 0) {
			ctx.setPhase("committing", "immediate");
		}
		for (const id of uniqueUnprivTargets) {
			if (ctx.signal.aborted) {
				throw new AppError("Cancelled", "Cleanup cancelled");
			}
			const preview = latestMap.get(id);
			if (!preview) continue;

			if (id === "thumbnails") {
				for (const dir of preview.candidatePaths ?? []) {
					ctx.log("meta", `Removing thumbnails in ${dir}`);
					cleanDirectoryContentsUnprivileged(dir, (entryPath) => {
						ctx.log("meta", `Removing ${entryPath}`);
					});
				}
				freedBytes += preview.estimatedBytes;
				applied.push(id);
			} else if (id === "browser_caches") {
				const defs = getBrowserDefinitions(this.env);
				const running = detectRunningBrowsers(defs, this.env);
				let cleanedDirs = 0;
				let cleanedBytes = 0;
				for (const def of defs) {
					if (running.has(def.id)) {
						ctx.log(
							"meta",
							`Skipping ${def.name} cache: browser became active before Apply`,
						);
						continue;
					}
					for (const dir of def.cacheDirs) {
						if (
							(preview.candidatePaths ?? []).includes(dir) &&
							existsSync(dir)
						) {
							cleanedBytes += measureDirTree(dir).bytes;
							ctx.log("meta", `Removing ${def.name} cache in ${dir}`);
							cleanDirectoryContentsUnprivileged(dir, (entryPath) => {
								ctx.log("meta", `Removing ${entryPath}`);
							});
							cleanedDirs += 1;
						}
					}
				}
				if (cleanedDirs > 0) {
					freedBytes += cleanedBytes;
					applied.push(id);
				}
			} else if (id === "dev_caches") {
				for (const dir of preview.candidatePaths ?? []) {
					cleanDirectoryContentsUnprivileged(dir);
				}
				freedBytes += preview.estimatedBytes;
				applied.push(id);
			} else if (id === "downloads_old") {
				const candidates = (preview.candidatePaths ?? []).filter((p) =>
					existsSync(p),
				);
				if (candidates.length > 0) {
					const staged = this.trashService.stagePaths(
						ctx.jobId,
						"cleaner",
						candidates,
						{
							confirmLargeCrossFs: opts.confirmLargeCrossFs,
							signal: ctx.signal,
						},
					);
					stagedCount += staged.stagedItems.length;
					freedBytes += staged.totalBytes;
				}
				applied.push(id);
			} else if (id === "xdg_trash") {
				for (const dir of preview.candidatePaths ?? []) {
					cleanDirectoryContentsUnprivileged(dir);
				}
				freedBytes += preview.estimatedBytes;
				applied.push(id);
			} else if (id === "prune_staging_trash") {
				const activeIds = this.db.listTrashItems(false).map((t) => t.id);
				if (activeIds.length > 0) {
					const purged = this.trashService.purgeItems(ctx.jobId, activeIds, {
						signal: ctx.signal,
					});
					freedBytes += purged.purgedBytes;
				}
				applied.push(id);
			}
		}

		if (opts.recordHistory && applied.length > 0) {
			this.recordCleanupHistory(
				ctx,
				applied,
				freedBytes,
				stagedCount,
				"succeeded",
			);
		}

		return { applied, freedBytes, stagedCount };
	}

	private recordCleanupHistory(
		ctx: JobExecutionContext,
		applied: CleanupTargetId[],
		freedBytes: number,
		stagedCount: number,
		applyStatus: "succeeded" | "failed" | "cancelled",
	): void {
		const completedAt = Date.now();
		const report: CleanupReport = {
			freedBytes,
			stagedCount,
			appliedTargetIds: applied,
			completedAt,
		};
		this.db.recordActionHistory({
			id: `act_${randomUUID().slice(0, 12)}`,
			jobId: ctx.jobId,
			domain: "cleaner",
			actionType: "cleanup_apply",
			summary:
				applyStatus === "succeeded"
					? `Cleaned ${applied.length} target(s), freed/staged ${freedBytes} bytes`
					: `Partial cleanup (${applied.length} applied before ${applyStatus})`,
			bytesDelta: freedBytes,
			rollbackRef: stagedCount > 0 ? `job:${ctx.jobId}` : null,
			inspector: {
				paths: applied,
				accountingBasis: "allocated",
				timestamp: report.completedAt,
				jobId: ctx.jobId,
			},
			status: applyStatus,
			createdAt: report.completedAt,
		});
	}

	private preflightDownloadsIfSelected(
		targetIds: readonly CleanupTargetId[],
		previewMap: ReadonlyMap<CleanupTargetId, CleanupPreviewItem>,
		confirmLargeCrossFs?: boolean,
	): void {
		if (!targetIds.includes("downloads_old")) return;
		const dlPreview = previewMap.get("downloads_old");
		if (!dlPreview) return;
		const dlCandidates = (dlPreview.candidatePaths ?? []).filter((p) =>
			existsSync(p),
		);
		if (dlCandidates.length > 0) {
			this.trashService.preflightPaths(dlCandidates, {
				confirmLargeCrossFs,
			});
		}
	}

	/**
	 * Applies privileged cleanup targets first (via job-bound session lease),
	 * then unprivileged targets, and records cleanup action history.
	 */
	async applyTargets(
		ctx: JobExecutionContext,
		targetIds: CleanupTargetId[],
		opts: {
			confirmLargeCrossFs?: boolean;
			previewItems?: CleanupPreviewItem[];
			continueOnError?: boolean;
			recordHistory?: boolean;
		} = {},
	): Promise<{
		applied: CleanupTargetId[];
		freedBytes: number;
		stagedCount: number;
	}> {
		ctx.setPhase("preparing", "immediate");
		const uniqueTargetIds = dedupeTargetIds(targetIds);
		const previewItems = opts.previewItems ?? this.getLatestPreview().items;
		const latestMap = new Map(previewItems.map((p) => [p.id, p]));
		const privTargets: CleanupTargetId[] = [];
		const unprivTargets: CleanupTargetId[] = [];

		for (const id of uniqueTargetIds) {
			const preview = latestMap.get(id);
			if (!preview) continue;
			if (preview.requiresPrivilege) {
				privTargets.push(id);
			} else {
				unprivTargets.push(id);
			}
		}

		// Re-check downloads_old EXDEV pre-flight right before any target mutates.
		this.preflightDownloadsIfSelected(
			unprivTargets,
			latestMap,
			opts.confirmLargeCrossFs,
		);

		const applied: CleanupTargetId[] = [];
		let freedBytes = 0;
		let stagedCount = 0;
		let applyStatus: "succeeded" | "failed" | "cancelled" = "succeeded";

		try {
			// Acquire Polkit & execute privileged targets FIRST so PolkitDenied/AgentMissing leaves zero data loss.
			if (privTargets.length > 0) {
				await this.privilegeSession.runJobTask("session", ctx, async (priv) => {
					const res = await this.applyPrivilegedTargetsWithSession(
						ctx,
						priv,
						privTargets,
						{
							continueOnError: opts.continueOnError,
							previewItems,
						},
					);
					applied.push(...res.applied);
					freedBytes += res.freedBytes;
				});
			}

			if (
				privTargets.length > 0 &&
				unprivTargets.length > 0 &&
				ctx.signal.aborted
			) {
				ctx.log(
					"meta",
					"Skipping remaining unprivileged targets after deferred cancellation",
				);
				throw new AppError("Cancelled", "Cleanup cancelled");
			}

			// Now run unprivileged deletions/staging/purges after Pre-Flight and Polkit auth passed.
			if (unprivTargets.length > 0) {
				const unprivRes = this.applyUnprivilegedTargets(ctx, unprivTargets, {
					confirmLargeCrossFs: opts.confirmLargeCrossFs,
					previewItems,
				});
				applied.push(...unprivRes.applied);
				freedBytes += unprivRes.freedBytes;
				stagedCount += unprivRes.stagedCount;
			}
		} catch (err) {
			applyStatus =
				(err instanceof AppError && err.code === "Cancelled") ||
				ctx.signal.aborted
					? "cancelled"
					: "failed";
			throw err;
		} finally {
			if ((opts.recordHistory ?? true) && applied.length > 0) {
				this.recordCleanupHistory(
					ctx,
					applied,
					freedBytes,
					stagedCount,
					applyStatus,
				);
			}
		}

		return { applied, freedBytes, stagedCount };
	}

	startApply(
		targetIds: CleanupTargetId[],
		opts: {
			expectedHash?: string;
			confirmHighFriction?: boolean;
			confirmLargeCrossFs?: boolean;
		} = {},
	): JobSubmitResult {
		const uniqueTargetIds = dedupeTargetIds(targetIds);
		if (uniqueTargetIds.length === 0) {
			throw new AppError(
				"ValidationError",
				"Select at least one cleanup target",
			);
		}
		const latestPreview = this.getLatestPreview();
		if (
			!opts.expectedHash ||
			!latestPreview.previewHash ||
			opts.expectedHash !== latestPreview.previewHash
		) {
			throw new AppError(
				"PreviewDrifted",
				"Cleanup preview is missing or stale; run dry-run preview before applying",
			);
		}
		const previewMap = new Map(latestPreview.items.map((p) => [p.id, p]));
		const highFrictionSelected = uniqueTargetIds.some(
			(id) =>
				id === "xdg_trash" ||
				id === "prune_staging_trash" ||
				previewMap.get(id)?.tier === "high-friction",
		);
		if (highFrictionSelected && !opts.confirmHighFriction) {
			throw new AppError(
				"ValidationError",
				"High-friction targets require explicit double confirmation",
			);
		}

		// Upfront Pre-Flight validation before queuing or mutating any target (EXDEV headroom / >1 GB confirm).
		this.preflightDownloadsIfSelected(
			uniqueTargetIds,
			previewMap,
			opts.confirmLargeCrossFs,
		);

		const sortedKey = [...uniqueTargetIds].sort().join(",");
		return this.supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: `cleaner:apply:${sortedKey}`,
			argvPreview: ["prune-clean-apply", ...uniqueTargetIds],
			run: async (ctx) => {
				const { applied, stagedCount } = await this.applyTargets(
					ctx,
					uniqueTargetIds,
					{
						confirmLargeCrossFs: opts.confirmLargeCrossFs,
						previewItems: latestPreview.items,
					},
				);
				ctx.log(
					"meta",
					`Cleanup complete: ${applied.length} applied, ${stagedCount} staged`,
				);
				ctx.setProgress(100);
			},
		});
	}
}
