/**
 * @file service.ts
 * @description Manages storage scan jobs, cached insights, Btrfs subvolume inspection, file-manager reveal, and trash staging.
 * @architecture Core service of the storage domain slice, coordinating `JobSupervisor`, `PruneDatabase`, `TrashService`, and `scanner.ts`.
 * @agent_note Validates root paths against excluded/manual-FUSE mounts before canonicalizing with `realpathSync`.
 */

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, resolve } from "node:path";
import type {
	EngineEventBus,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	TrashService,
} from "#bun/engine/index.ts";
import { BunCommandRunner, type CommandRunner } from "#bun/platform/exec.ts";
import { redactSensitiveText } from "#bun/platform/logger.ts";
import { AppError, assertNonEmptyPath } from "#shared/errors.ts";
import type {
	BtrfsSubvolumeEntry,
	StorageInsights,
} from "#shared/schemas/storage.ts";
import type {
	AccountingBasis,
	JobSubmitResult,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import { findActiveMount, runStorageScan } from "./scanner";

function resolveNonEmptyPath(rawPath: string, label = "Path"): string {
	assertNonEmptyPath(rawPath, label);
	return resolve(rawPath);
}

function normalizeRootPath(
	rawPath: string,
	caps: SystemCapabilities,
	allowManualFuse = false,
): string {
	const resolved = resolveNonEmptyPath(rawPath, "Scan root path");
	const activeMount = findActiveMount(
		resolved,
		caps.mounts,
		caps.excludedMounts,
	);
	if (
		activeMount &&
		(activeMount.classification === "excluded" ||
			(activeMount.classification === "manual-fuse" && !allowManualFuse))
	) {
		return resolved;
	}
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

/**
 * Coordinates storage usage scans, Btrfs subvolume queries, and safe trash staging.
 */
export class StorageService {
	private readonly supervisor: JobSupervisor;
	private readonly db: PruneDatabase;
	private readonly bus: EngineEventBus;
	private readonly privilegeSession: PrivilegeSessionManager;
	private readonly trashService: TrashService;
	private readonly getCapabilities: () => SystemCapabilities;
	private readonly runner: CommandRunner;

	constructor(deps: {
		supervisor: JobSupervisor;
		db: PruneDatabase;
		bus: EngineEventBus;
		privilegeSession: PrivilegeSessionManager;
		trashService: TrashService;
		getCapabilities: () => SystemCapabilities;
		runner?: CommandRunner;
	}) {
		this.supervisor = deps.supervisor;
		this.db = deps.db;
		this.bus = deps.bus;
		this.privilegeSession = deps.privilegeSession;
		this.trashService = deps.trashService;
		this.getCapabilities = deps.getCapabilities;
		this.runner = deps.runner ?? new BunCommandRunner();
	}

	startScan(
		rootPath: string,
		basis: AccountingBasis = "allocated",
		allowManualFuse = false,
	): JobSubmitResult {
		const caps = this.getCapabilities();
		const normalizedRoot = normalizeRootPath(rootPath, caps, allowManualFuse);
		const normalizedBasis = basis === "apparent" ? "apparent" : "allocated";
		return this.supervisor.submit({
			domain: "storage",
			kind: "storage_scan",
			lane: "scan",
			dedupeKey: `storage:scan:${normalizedRoot}:${normalizedBasis}:${allowManualFuse ? "1" : "0"}`,
			argvPreview: [
				"readdir+lstat",
				`--basis=${normalizedBasis}`,
				"--max-depth=5",
				"--top-n=40",
				normalizedRoot,
			],
			run: async (ctx) => {
				ctx.setPhase("preparing", "immediate");
				ctx.log(
					"meta",
					`Starting ${normalizedBasis} traversal on ${normalizedRoot}`,
				);

				const output = await runStorageScan({
					rootPath: normalizedRoot,
					basis: normalizedBasis,
					allowManualFuse,
					mounts: caps.mounts,
					excludedMounts: caps.excludedMounts,
					signal: ctx.signal,
					onDelta: (delta) => {
						this.bus.publishStorageDelta({
							jobId: ctx.jobId,
							rootPath: normalizedRoot,
							scannedFiles: delta.scannedFiles,
							scannedBytes: delta.scannedBytes,
							eaccesCount: delta.eaccesCount,
							partialTree: delta.partialTree,
							isFinal: false,
						});
					},
				});

				const insights: StorageInsights = {
					rootPath: output.rootPath,
					basis: output.basis,
					totalBytes: output.totalBytes,
					apparentTotalBytes: output.apparentTotalBytes,
					eaccesCount: output.eaccesCount,
					btrfsSnapshotsActive: output.btrfsSnapshotsActive,
					tree: output.tree,
					largeFiles: output.largeFiles,
					scannedAt: Date.now(),
					inspector: {
						paths: [output.rootPath],
						argv: ["readdir+lstat", `--basis=${output.basis}`, output.rootPath],
						accountingBasis: output.basis,
						timestamp: Date.now(),
						jobId: ctx.jobId,
						notes: output.btrfsSnapshotsActive
							? "Btrfs subvolumes/snapshots detected; snapshot subvolumes excluded and CoW shared extents may overlap."
							: undefined,
					},
				};

				this.db.saveScanSnapshot(
					"storage-root",
					output.rootPath,
					insights,
					output.totalBytes,
					0,
					output.durationMs,
					insights.scannedAt,
				);

				this.bus.publishStorageDelta({
					jobId: ctx.jobId,
					rootPath: output.rootPath,
					scannedFiles: output.scannedFiles,
					scannedBytes: output.totalBytes,
					eaccesCount: output.eaccesCount,
					partialTree: output.tree,
					isFinal: true,
				});

				ctx.log(
					"meta",
					`Completed scan: ${output.scannedFiles} files, ${output.totalBytes} bytes allocated (${output.eaccesCount} EACCES)`,
				);
				ctx.setProgress(100);
			},
		});
	}

	getLatestInsights(rootPath: string = homedir()): StorageInsights | null {
		return this.db.getLatestScanSnapshot<StorageInsights>(
			"storage-root",
			normalizeRootPath(rootPath, this.getCapabilities()),
		);
	}

	stagePaths(paths: string[], confirmLargeCrossFs = false): JobSubmitResult {
		this.trashService.preflightPaths(paths, { confirmLargeCrossFs });
		return this.supervisor.submit({
			domain: "storage",
			kind: "trash_stage",
			lane: "mutation",
			lockScope: "none",
			argvPreview: ["prune-trash-stage", ...paths.slice(0, 5)],
			run: async (ctx) => {
				ctx.setPhase("committing", "immediate");
				const res = this.trashService.stagePaths(ctx.jobId, "storage", paths, {
					confirmLargeCrossFs,
					signal: ctx.signal,
				});
				ctx.log(
					"meta",
					`Staged ${res.stagedItems.length} item(s) (${res.totalBytes} bytes)`,
				);
				ctx.setProgress(100);
			},
		});
	}

	async inspectBtrfsSubvolumes(
		mountPath = "/",
	): Promise<BtrfsSubvolumeEntry[]> {
		const lines: string[] = [];
		await this.privilegeSession.execute("session", {
			action: "btrfs_subvolume_list",
			params: { mount_path: mountPath },
			onLog: (stream, line) => {
				if (stream === "stdout") lines.push(line);
			},
		});

		const entries: BtrfsSubvolumeEntry[] = [];
		for (const line of lines) {
			const m = line.match(/^ID\s+(\d+)\s+.*?\spath\s+(.+)$/);
			if (m?.[1] && m[2]) {
				const path = m[2].trim();
				entries.push({
					id: Number(m[1]),
					path,
					isSnapshot: /snapshot|timeshift/i.test(path),
					isReadOnly: false,
					exclusiveBytes: null,
				});
			}
		}
		return entries;
	}

	/** Opens the target directory (or parent directory for a file) in the desktop file manager. */
	async revealInFileManager(
		path: string,
		runner: CommandRunner = this.runner,
	): Promise<{ revealed: boolean; path: string }> {
		const abs = resolveNonEmptyPath(path, "Target path");
		if (path.includes("#other")) {
			throw new AppError(
				"ValidationError",
				"Cannot reveal synthetic Other bucket in file manager",
			);
		}
		if (!existsSync(abs)) {
			throw new AppError("NotFound", `Path does not exist: ${abs}`);
		}
		const target = lstatSync(abs).isDirectory() ? abs : dirname(abs);
		const argv = ["xdg-open", target];
		const res = runner.launchDetached
			? await runner.launchDetached(argv)
			: await runner.run(argv, { timeoutMs: 4000 });
		if (res.cancelled || res.timedOut || res.exitCode !== 0) {
			const detail = redactSensitiveText(res.stderr.trim());
			throw new AppError(
				"CommandFailed",
				detail
					? `Failed to open file manager: ${detail}`
					: `Failed to open file manager (exit code ${res.exitCode})`,
				detail || undefined,
			);
		}
		return { revealed: true, path: target };
	}
}
