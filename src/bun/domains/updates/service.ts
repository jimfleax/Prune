/**
 * @file service.ts
 * @description Checks for system and Flatpak updates, evaluates One-Tap eligibility, and applies updates via the privileged helper.
 * @architecture Core service of the updates domain slice, coordinating `JobSupervisor`, `PruneDatabase`, `PrivilegeSessionManager`, and `parsers.ts`.
 * @agent_note Enforces immutable-OS guards, AC power and free-space checks, snapshot policy, and `previewDigest` matching before applying updates.
 */

import { randomUUID } from "node:crypto";
import { existsSync, statfsSync } from "node:fs";
import type {
	HelperActionMap,
	JobExecutionContext,
	JobPrivilegeSession,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
} from "#bun/engine/index.ts";
import {
	type CommandResult,
	type CommandRunner,
	throwIfAborted,
} from "#bun/platform/exec.ts";
import { probeOrphanPackages, probePowerSupply } from "#bun/platform/probes.ts";
import { AppError, isFatalPrivilegeOrCancelError } from "#shared/errors.ts";
import type {
	JobSubmitResult,
	PackageManagerId,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import type {
	UpdateApplyResult,
	UpdatePackageItem,
	UpdateSummary,
} from "#shared/schemas/updates.ts";
import {
	computeUpdatesDigest,
	parseAptSimulatedUpgrade,
	parseDnfCheckUpgrade,
	parseFlatpakUpdates,
	parsePacmanCheckUpdates,
	parseSnapRefreshList,
	parseZypperUpdates,
} from "./parsers";

const FIVE_GB = 5 * 1024 * 1024 * 1024;

export interface OneTapUpdateEligibility {
	native: {
		eligible: boolean;
		source?: PackageManagerId;
		count: number;
		digest?: string;
		skipReason?: string;
	};
	flatpak: {
		eligible: boolean;
		count: number;
		digest?: string;
		skipReason?: string;
	};
}

export interface ApplyUpdateOptions {
	source: PackageManagerId;
	createSnapshot?: boolean;
	allowWithoutSnapshot?: boolean;
	allowBattery?: boolean;
	expectedCount?: number;
	previewDigest?: string;
	appIds?: string[];
}

export interface UpdatesEnvironment {
	sysPowerPath?: string;
	rebootRequiredPath?: string;
	statfs?: (path: string) => { bavail: number; bsize: number };
}

type SourcePolicyResult =
	| {
			allowed: true;
			manager: "dnf" | "apt" | "pacman" | "flatpak";
			wantsSnapshot: boolean;
			snapshotTool: SystemCapabilities["snapshotTools"][number] | undefined;
			snapperCfg: string;
	  }
	| {
			allowed: false;
			code: "ValidationError" | "ImmutableOs" | "LowSpace";
			message: string;
			skipReason: string;
	  };

/**
 * Manages package update discovery, One-Tap eligibility evaluation, and privileged update application.
 */
export class UpdatesService {
	private readonly supervisor: JobSupervisor;
	private readonly db: PruneDatabase;
	private readonly runner: CommandRunner;
	private readonly privilegeSession: PrivilegeSessionManager;
	private readonly getCapabilities: () => SystemCapabilities;
	private readonly env: UpdatesEnvironment;

	constructor(deps: {
		supervisor: JobSupervisor;
		db: PruneDatabase;
		runner: CommandRunner;
		privilegeSession: PrivilegeSessionManager;
		getCapabilities: () => SystemCapabilities;
		env?: UpdatesEnvironment;
	}) {
		this.supervisor = deps.supervisor;
		this.db = deps.db;
		this.runner = deps.runner;
		this.privilegeSession = deps.privilegeSession;
		this.getCapabilities = deps.getCapabilities;
		this.env = deps.env ?? {};
	}

	getCachedSummary(): UpdateSummary | null {
		return this.db.getLatestScanSnapshot<UpdateSummary>(
			"updates-summary",
			"system",
		);
	}

	private async runProbe(
		argv: string[],
		timeoutMs: number,
		signal?: AbortSignal,
	): Promise<CommandResult> {
		const res = await this.runner.run(argv, { timeoutMs, signal });
		throwIfAborted(signal, res.cancelled, "Update check cancelled");
		return res;
	}

	async probeSummary(
		refresh = false,
		signal?: AbortSignal,
		onProgress?: (message: string) => void,
	): Promise<UpdateSummary> {
		throwIfAborted(signal, false, "Update check cancelled");
		const caps = this.getCapabilities();
		const now = Date.now();
		const items: UpdatePackageItem[] = [];
		const argvNotes: string[] = [];
		let networkFailed = false;

		if (caps.packageManagers.includes("dnf")) {
			const dnfBin = this.runner.hasBinary("dnf5") ? "dnf5" : "dnf";
			onProgress?.(
				refresh
					? `Refreshing ${dnfBin} update metadata`
					: `Checking ${dnfBin} updates`,
			);
			const args = refresh
				? [dnfBin, "check-upgrade", "--refresh", "-q"]
				: [dnfBin, "check-upgrade", "-q"];
			argvNotes.push(args.join(" "));
			const res = await this.runProbe(args, 25_000, signal);
			if (res.exitCode === 100) {
				items.push(...parseDnfCheckUpgrade(res.stdout));
			} else if (res.exitCode !== 0) {
				networkFailed = true;
			}
		}

		if (caps.packageManagers.includes("apt")) {
			onProgress?.("Checking apt-get pending upgrades");
			argvNotes.push("apt-get -s upgrade --with-new-pkgs");
			const res = await this.runProbe(
				["apt-get", "-s", "upgrade", "--with-new-pkgs"],
				15_000,
				signal,
			);
			if (res.exitCode === 0) {
				items.push(...parseAptSimulatedUpgrade(res.stdout));
			} else {
				networkFailed = true;
			}
		}

		if (
			caps.packageManagers.includes("pacman") &&
			this.runner.hasBinary("checkupdates")
		) {
			onProgress?.("Checking pacman updates via checkupdates");
			// Safe Arch check: NEVER execute pacman -Sy!
			argvNotes.push("checkupdates");
			const res = await this.runProbe(["checkupdates"], 25_000, signal);
			if (res.exitCode === 0) {
				items.push(...parsePacmanCheckUpdates(res.stdout));
			} else if (res.exitCode !== 2) {
				networkFailed = true;
			}
		}

		if (caps.packageManagers.includes("flatpak")) {
			onProgress?.("Checking Flatpak system updates");
			argvNotes.push("flatpak remote-ls --updates --columns=ref,version");
			const fpRes = await this.runProbe(
				[
					"flatpak",
					"remote-ls",
					"--updates",
					"--system",
					"--columns=ref,version",
				],
				20_000,
				signal,
			);
			if (fpRes.exitCode === 0) {
				items.push(...parseFlatpakUpdates(fpRes.stdout));
			}
		}

		if (caps.packageManagers.includes("zypper")) {
			const zRes = await this.runProbe(
				["zypper", "--non-interactive", "lu"],
				20_000,
				signal,
			);
			if (zRes.exitCode === 0) items.push(...parseZypperUpdates(zRes.stdout));
		}

		if (caps.packageManagers.includes("snap")) {
			const sRes = await this.runProbe(
				["snap", "refresh", "--list"],
				15_000,
				signal,
			);
			if (sRes.exitCode === 0) items.push(...parseSnapRefreshList(sRes.stdout));
		}

		const cached = this.getCachedSummary();
		if (networkFailed && items.length === 0 && cached) {
			return { ...cached, isOfflineFallback: true };
		}

		let rebootRequired = existsSync(
			this.env.rebootRequiredPath ?? "/run/reboot-required",
		);
		if (!rebootRequired && caps.packageManagers.includes("dnf")) {
			const dnfBin = this.runner.hasBinary("dnf5") ? "dnf5" : "dnf";
			const nr = await this.runProbe(
				[dnfBin, "needs-restarting", "-r"],
				5000,
				signal,
			);
			if (nr.exitCode === 1) rebootRequired = true;
		}

		const digestBySource: Partial<Record<PackageManagerId, string>> = {};
		for (const src of ["dnf", "apt", "pacman", "flatpak"] as const) {
			const sub = items.filter((i) => i.source === src);
			if (sub.length > 0) {
				digestBySource[src] = computeUpdatesDigest(sub);
			}
		}

		const nativeMgr = caps.packageManagers.find(
			(m): m is "dnf" | "apt" | "pacman" =>
				m === "dnf" || m === "apt" || m === "pacman",
		);
		const orphanCount = (
			await probeOrphanPackages(this.runner, nativeMgr, {
				isImmutableOs: caps.isImmutableOs,
				signal,
			})
		).length;

		const summary: UpdateSummary = {
			items,
			previewDigestBySource: digestBySource,
			orphanCount,
			lastCheckedAt: now,
			isOfflineFallback: false,
			rebootRequired,
			snapshotConfigured: caps.snapshotTools.length > 0,
			batteryLow: probePowerSupply(this.env.sysPowerPath).batteryLow,
			inspector: {
				argv: argvNotes,
				accountingBasis: "repo-reported",
				timestamp: now,
			},
		};

		throwIfAborted(signal, false, "Update check cancelled");
		this.db.saveScanSnapshot(
			"updates-summary",
			"system",
			summary,
			0,
			items.length,
			0,
			now,
		);
		return summary;
	}

	startCheck(refresh = false): JobSubmitResult {
		return this.supervisor.submit({
			domain: "updates",
			kind: "update_check",
			lane: "probe",
			lockScope: "pkg-db",
			dedupeKey: `updates:check:${refresh ? "refresh" : "cached"}`,
			argvPreview: ["prune-update-check"],
			run: async (ctx) => {
				ctx.setPhase("preparing", "immediate");
				const summary = await this.probeSummary(refresh, ctx.signal);
				ctx.log(
					"meta",
					`Update check complete: ${summary.items.length} pending item(s), rebootRequired=${summary.rebootRequired}`,
				);
				ctx.setProgress(100);
			},
		});
	}

	private evaluateSourcePolicy(
		source: PackageManagerId,
		options?: { createSnapshot?: boolean; allowWithoutSnapshot?: boolean },
	): SourcePolicyResult {
		const caps = this.getCapabilities();
		if (source === "zypper" || source === "snap") {
			return {
				allowed: false,
				code: "ValidationError",
				message: `Updates for '${source}' are read-only best-effort in v1.0; use the copyable CLI command`,
				skipReason: "Read-only package manager (update manually)",
			};
		}
		if (caps.isImmutableOs && source !== "flatpak") {
			return {
				allowed: false,
				code: "ImmutableOs",
				message:
					"Native OS package mutations are disabled on immutable operating systems",
				skipReason: "Read-only OS — native updates disabled",
			};
		}

		const settings = this.db.getSettings();
		let wantsSnapshot =
			caps.snapshotTools.length > 0 &&
			source !== "flatpak" &&
			(options?.createSnapshot ?? settings.snapshotsDefaultOn);

		if (wantsSnapshot) {
			try {
				const readStatfs = this.env.statfs ?? statfsSync;
				const sfs = readStatfs("/");
				const avail = Number(sfs.bavail) * Number(sfs.bsize);
				if (avail < FIVE_GB) {
					if (options?.allowWithoutSnapshot) {
						wantsSnapshot = false;
					} else {
						return {
							allowed: false,
							code: "LowSpace",
							message: `Root filesystem has under 5 GB free (${avail} bytes); free space or proceed without snapshot`,
							skipReason: "Under 5 GB free for pre-update snapshot",
						};
					}
				}
			} catch {
				// Ignore statfs error; helper re-checks before snapshot_create_pre.
			}
		}

		return {
			allowed: true,
			manager: source,
			wantsSnapshot,
			snapshotTool: caps.snapshotTools[0],
			snapperCfg: caps.snapperConfig ?? "root",
		};
	}

	evaluateOneTapEligibility(
		summary: UpdateSummary,
		networkOnline: boolean,
	): OneTapUpdateEligibility {
		const nativeItems = summary.items.filter(
			(i) => i.source === "dnf" || i.source === "apt" || i.source === "pacman",
		);
		const readOnlyItems = summary.items.filter(
			(i) => i.source === "zypper" || i.source === "snap",
		);
		const flatpakItems = summary.items.filter((i) => i.source === "flatpak");

		let native: OneTapUpdateEligibility["native"] = {
			eligible: false,
			count: 0,
		};

		if (nativeItems.length > 0) {
			const source = nativeItems[0]?.source;
			const count = nativeItems.length;
			const hasRebootLikely = nativeItems.some(
				(i) => i.tags.includes("kernel") || i.tags.includes("reboot-likely"),
			);
			const policy = source ? this.evaluateSourcePolicy(source) : null;

			if (!networkOnline) {
				native = {
					eligible: false,
					source,
					count,
					skipReason: "Offline — skipped system updates",
				};
			} else if (policy && !policy.allowed && policy.code !== "LowSpace") {
				native = {
					eligible: false,
					source,
					count,
					skipReason: policy.skipReason,
				};
			} else if (summary.rebootRequired) {
				native = {
					eligible: false,
					source,
					count,
					skipReason: "System restart already required",
				};
			} else if (hasRebootLikely) {
				native = {
					eligible: false,
					source,
					count,
					skipReason: "Restart-likely or kernel update requires manual review",
				};
			} else if (summary.batteryLow) {
				native = {
					eligible: false,
					source,
					count,
					skipReason: "Battery under 30% off AC power",
				};
			} else if (policy && !policy.allowed) {
				native = {
					eligible: false,
					source,
					count,
					skipReason: policy.skipReason,
				};
			} else {
				native = {
					eligible: true,
					source,
					count,
					digest: source ? summary.previewDigestBySource?.[source] : undefined,
				};
			}
		} else if (readOnlyItems.length > 0) {
			const roSource = readOnlyItems[0]?.source ?? "zypper";
			const policy = this.evaluateSourcePolicy(roSource);
			native = {
				eligible: false,
				count: readOnlyItems.length,
				skipReason: policy.allowed
					? "Read-only package manager (update manually)"
					: policy.skipReason,
			};
		}

		let flatpak: OneTapUpdateEligibility["flatpak"] = {
			eligible: false,
			count: 0,
		};
		if (flatpakItems.length > 0) {
			const policy = this.evaluateSourcePolicy("flatpak");
			if (!networkOnline) {
				flatpak = {
					eligible: false,
					count: flatpakItems.length,
					skipReason: "Offline — skipped Flatpak updates",
				};
			} else if (!policy.allowed) {
				flatpak = {
					eligible: false,
					count: flatpakItems.length,
					skipReason: policy.skipReason,
				};
			} else {
				flatpak = {
					eligible: true,
					count: flatpakItems.length,
					digest: summary.previewDigestBySource?.flatpak,
				};
			}
		}

		return { native, flatpak };
	}

	private validateApplyOptions(opts: ApplyUpdateOptions) {
		const policy = this.evaluateSourcePolicy(opts.source, {
			createSnapshot: opts.createSnapshot,
			allowWithoutSnapshot: opts.allowWithoutSnapshot,
		});
		if (!policy.allowed) {
			throw new AppError(policy.code, policy.message);
		}
		return policy;
	}

	async applyWithPrivilegedSession(
		ctx: JobExecutionContext,
		priv: JobPrivilegeSession<"session">,
		opts: ApplyUpdateOptions,
	): Promise<UpdateApplyResult> {
		const { manager, wantsSnapshot, snapshotTool, snapperCfg } =
			this.validateApplyOptions(opts);
		const now = Date.now();
		const recoveryHint =
			opts.source === "dnf"
				? "sudo dnf history undo last"
				: opts.source === "pacman"
					? "Review /var/log/pacman.log and downgrade via /var/cache/pacman/pkg"
					: "Review /var/log/apt/history.log";

		let preSnapshotId: string | undefined;
		let postSnapshotId: string | undefined;
		let upgradeError: unknown = null;

		if (wantsSnapshot && snapshotTool) {
			ctx.log("meta", `Creating pre-update ${snapshotTool} snapshot`);
			try {
				const preRes = await priv.execute({
					action: "snapshot_create_pre",
					params: {
						tool: snapshotTool,
						config: snapperCfg,
						job_id: ctx.jobId,
						description: "Prune pre-update",
					},
				});
				if (preRes.snapshotId !== undefined) {
					preSnapshotId = String(preRes.snapshotId);
				}
			} catch (snapErr) {
				if (
					!opts.allowWithoutSnapshot ||
					isFatalPrivilegeOrCancelError(snapErr) ||
					ctx.signal.aborted ||
					(snapErr instanceof Error && snapErr.name === "AbortError")
				) {
					throw snapErr;
				}
				ctx.log(
					"meta",
					"Pre-update snapshot failed; continuing because user confirmed proceed without snapshot.",
				);
			}
		}

		ctx.log(
			"meta",
			`Running ${opts.source} upgrade (${opts.expectedCount ?? "all"} package(s))`,
		);
		try {
			await priv.execute({
				action: "pkg_upgrade",
				params: {
					manager,
					scope: "system",
					allow_battery: Boolean(opts.allowBattery),
					...(opts.expectedCount !== undefined
						? { expected_count: opts.expectedCount }
						: {}),
					...(opts.previewDigest ? { preview_digest: opts.previewDigest } : {}),
					...(opts.appIds ? { app_ids: opts.appIds } : {}),
				},
			});
		} catch (err) {
			upgradeError = err;
		} finally {
			// Always close a created pre snapshot even if pkg_upgrade failed or was cancelled mid-flight.
			if (preSnapshotId && snapshotTool) {
				ctx.log("meta", `Closing post-update ${snapshotTool} snapshot`);
				try {
					const preId = Number(preSnapshotId);
					const postParams: HelperActionMap["snapshot_create_post"]["params"] =
						{
							tool: snapshotTool,
							config: snapperCfg,
							job_id: ctx.jobId,
							description: "Prune post-update",
							failed: Boolean(upgradeError),
							...(snapshotTool === "snapper" &&
							Number.isInteger(preId) &&
							preId > 0
								? { pre_id: preId }
								: {}),
						};
					const postRes = await priv.execute({
						action: "snapshot_create_post",
						params: postParams,
						allowAfterAbort: true,
					});
					if (postRes.snapshotId !== undefined) {
						postSnapshotId = String(postRes.snapshotId);
					}
				} catch (postErr) {
					ctx.log(
						"stderr",
						`Post-update snapshot failed: ${postErr instanceof Error ? postErr.message : String(postErr)}`,
					);
				}
			}
		}

		const rollbackRef = preSnapshotId
			? postSnapshotId
				? `${preSnapshotId}..${postSnapshotId}`
				: `${preSnapshotId}`
			: null;

		const applyResult: UpdateApplyResult = {
			source: opts.source,
			upgradedCount: opts.expectedCount ?? 0,
			preSnapshotId,
			postSnapshotId,
			rebootRequired: existsSync(
				this.env.rebootRequiredPath ?? "/run/reboot-required",
			),
			recoveryHint: rollbackRef
				? snapshotTool === "timeshift"
					? `sudo timeshift --restore --snapshot '${preSnapshotId}'`
					: `sudo snapper -c ${snapperCfg} undochange ${rollbackRef}`
				: recoveryHint,
		};

		const isCancelled =
			(upgradeError instanceof AppError && upgradeError.code === "Cancelled") ||
			(upgradeError instanceof Error && upgradeError.name === "AbortError");

		this.db.recordActionHistory({
			id: `act_${randomUUID().slice(0, 12)}`,
			jobId: ctx.jobId,
			domain: "updates",
			actionType: "pkg_upgrade",
			summary: isCancelled
				? `Update (${opts.source}) cancelled`
				: upgradeError
					? `Update (${opts.source}) failed cleanly`
					: `Updated ${opts.source} packages`,
			bytesDelta: 0,
			rollbackRef,
			inspector: {
				argv: [opts.source, "upgrade"],
				accountingBasis: "repo-reported",
				timestamp: now,
				jobId: ctx.jobId,
				notes: applyResult.recoveryHint,
			},
			status: isCancelled ? "cancelled" : upgradeError ? "failed" : "succeeded",
			createdAt: now,
		});

		if (upgradeError) {
			throw upgradeError;
		}
		return applyResult;
	}

	startApply(opts: ApplyUpdateOptions): JobSubmitResult {
		this.validateApplyOptions(opts);

		return this.supervisor.submit({
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: `updates:apply:${opts.source}`,
			argvPreview: [opts.source, "upgrade"],
			run: async (ctx) => {
				await this.privilegeSession.runJobTask("session", ctx, (priv) =>
					this.applyWithPrivilegedSession(ctx, priv, opts),
				);
				ctx.markCommitted?.();
				ctx.setProgress(100);
			},
		});
	}
}
