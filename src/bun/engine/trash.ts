import { randomUUID } from "node:crypto";
import {
	chmodSync,
	closeSync,
	cpSync,
	existsSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	type Stats,
	statfsSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { AppError } from "#shared/errors.ts";
import type {
	DomainId,
	JobSubmitResult,
	TrashItemDto,
	TrashItemStatus,
} from "#shared/schemas/system.ts";
import { type PruneDatabase, resolvePruneDataDir } from "./db";
import type { EngineEventBus } from "./event-bus";
import type { JobSupervisor } from "./jobs";

const EXDEV_HEADROOM_BYTES = 500 * 1024 * 1024; // 500 MB
const EXDEV_CONFIRM_THRESHOLD_BYTES = 1024 * 1024 * 1024; // 1 GB
const DEFAULT_EXPIRY_MS = 30 * 24 * 60 * 60 * 1000;

const PROTECTED_SYSTEM_PATHS = new Set([
	"/",
	"/bin",
	"/boot",
	"/dev",
	"/etc",
	"/home",
	"/lib",
	"/lib64",
	"/media",
	"/mnt",
	"/opt",
	"/proc",
	"/root",
	"/run",
	"/sbin",
	"/srv",
	"/sys",
	"/tmp",
	"/usr",
	"/var",
]);

export function resolvePruneTrashDir(): string {
	return join(resolvePruneDataDir(), "trash");
}

function resolveUserHome(): string {
	return process.env.HOME?.trim() || homedir();
}

function resolveDesktopXdgTrashDir(): string {
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const base =
		xdgData && xdgData.length > 0
			? xdgData
			: join(resolveUserHome(), ".local", "share");
	return join(base, "Trash");
}

/** Minimal stat subset needed by TrashService target validation and sizing. */
export type TrashStatLike = Pick<
	Stats,
	"dev" | "ino" | "mode" | "blocks" | "size" | "isSymbolicLink" | "isDirectory"
>;

/** Optional filesystem probes for deterministic TrashService testing. */
export interface TrashFsProbes {
	lstat?: (path: string) => TrashStatLike;
	availableBytes?: (dirPath: string) => number;
}

function measureEntrySize(
	targetPath: string,
	lstat: (path: string) => TrashStatLike = lstatSync,
): {
	bytes: number;
	itemCount: number;
	isDir: boolean;
} {
	const st = lstat(targetPath);
	if (st.isSymbolicLink() || !st.isDirectory()) {
		return {
			bytes: Number(st.blocks) * 512 || Number(st.size),
			itemCount: 1,
			isDir: false,
		};
	}

	let bytes = 0;
	let itemCount = 0;
	const stack = [targetPath];
	while (stack.length > 0) {
		const dir = stack.pop();
		if (!dir) break;
		let entries: string[];
		try {
			entries = readdirSync(dir);
		} catch {
			continue;
		}
		for (const name of entries) {
			const child = join(dir, name);
			try {
				const childSt = lstat(child);
				if (childSt.isDirectory() && !childSt.isSymbolicLink()) {
					stack.push(child);
				} else {
					bytes += Number(childSt.blocks) * 512 || Number(childSt.size);
					itemCount += 1;
				}
			} catch {
				// Ignore transient ENOENT during staging measurement.
			}
		}
	}
	return { bytes, itemCount: Math.max(1, itemCount), isDir: true };
}

function getAvailableBytes(dirPath: string): number {
	const sfs = statfsSync(dirPath);
	return Number(sfs.bavail) * Number(sfs.bsize);
}

function fsyncDirectoryBestEffort(dirPath: string): void {
	try {
		const fd = openSync(dirPath, 0);
		try {
			fsyncSync(fd);
		} finally {
			closeSync(fd);
		}
	} catch {
		// Directory fsync may fail on certain virtual/sandbox filesystems.
	}
}

export class TrashService {
	private readonly db: PruneDatabase;
	private readonly bus: EngineEventBus;
	private readonly lstat: (path: string) => TrashStatLike;
	private readonly availableBytes: (dirPath: string) => number;

	constructor(
		db: PruneDatabase,
		bus: EngineEventBus,
		probes: TrashFsProbes = {},
	) {
		this.db = db;
		this.bus = bus;
		this.lstat = probes.lstat ?? lstatSync;
		this.availableBytes = probes.availableBytes ?? getAvailableBytes;
	}

	/** Reconcile incomplete staging/copied trash rows left behind by an abrupt exit. */
	reconcileOnStartup(): {
		missingTrashItems: number;
		recoveredTrashItems: number;
		cleanedPartialStaging: number;
	} {
		const now = Date.now();
		const rows = this.db.listIncompleteTrashItems();
		const updates: Array<{
			id: string;
			status: TrashItemStatus;
			resolvedAt: number | null;
		}> = [];

		let missingTrashItems = 0;
		let recoveredTrashItems = 0;
		let cleanedPartialStaging = 0;

		for (const row of rows) {
			const origExists = existsSync(row.originalPath);
			const stagedExists = existsSync(row.stagedPath);

			if (row.status === "copied") {
				// Two-phase EXDEV copy+fsync+verify succeeded before crash while unlinking source.
				// Never delete stagedPath here; promote to staged when stagedExists.
				if (stagedExists) {
					updates.push({ id: row.id, status: "staged", resolvedAt: null });
					recoveredTrashItems += 1;
				} else if (origExists) {
					updates.push({ id: row.id, status: "cancelled", resolvedAt: now });
				} else {
					updates.push({ id: row.id, status: "missing", resolvedAt: now });
					missingTrashItems += 1;
				}
				continue;
			}

			if (origExists && stagedExists) {
				// Crash during 'staging' copy before any source unlink: recursively remove partial staged copy.
				try {
					rmSync(row.stagedPath, { recursive: true, force: true });
				} catch {
					// Best-effort cleanup of partial staged copy.
				}
				updates.push({ id: row.id, status: "failed", resolvedAt: now });
				cleanedPartialStaging += 1;
			} else if (!origExists && stagedExists) {
				updates.push({ id: row.id, status: "staged", resolvedAt: null });
				recoveredTrashItems += 1;
			} else if (origExists && !stagedExists) {
				updates.push({ id: row.id, status: "cancelled", resolvedAt: now });
			} else {
				updates.push({ id: row.id, status: "missing", resolvedAt: now });
				missingTrashItems += 1;
			}
		}

		this.db.applyTrashReconciliation(updates);
		this.publishUpdated();

		return {
			missingTrashItems,
			recoveredTrashItems,
			cleanedPartialStaging,
		};
	}

	/** Enqueue a priority mutation job to restore staged trash items. */
	startRestore(supervisor: JobSupervisor, ids: string[]): JobSubmitResult {
		return supervisor.submit({
			domain: "cleaner",
			kind: "trash_restore",
			lane: "mutation",
			lockScope: "none",
			priority: true,
			argvPreview: ["prune-trash-restore", ...ids],
			run: async (ctx) => {
				ctx.setPhase("committing", "immediate");
				const res = this.restoreItems(ctx.jobId, ids);
				ctx.log("meta", `Restored ${res.restoredCount} item(s)`);
				ctx.setProgress(100);
			},
		});
	}

	/** Enqueue a mutation job to permanently purge staged trash items. */
	startPurge(supervisor: JobSupervisor, ids: string[]): JobSubmitResult {
		return supervisor.submit({
			domain: "cleaner",
			kind: "trash_purge",
			lane: "mutation",
			lockScope: "none",
			argvPreview: ["prune-trash-purge", ...ids],
			run: async (ctx) => {
				ctx.setPhase("committing", "immediate");
				const res = this.purgeItems(ctx.jobId, ids);
				ctx.log(
					"meta",
					`Purged ${res.purgedCount} item(s) (${res.purgedBytes} bytes)`,
				);
				ctx.setProgress(100);
			},
		});
	}

	ensureTrashRoot(): string {
		const dir = resolvePruneTrashDir();
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		try {
			chmodSync(dir, 0o700);
		} catch {
			// Best-effort hardening.
		}
		return dir;
	}

	validateSafeUserTarget(rawPath: string): {
		canonicalPath: string;
		isDir: boolean;
		bytes: number;
		itemCount: number;
		dev: number;
		ino: number;
		mode: number;
	} {
		if (rawPath.includes("#other")) {
			throw new AppError(
				"ValidationError",
				"Synthetic 'Other' treemap bucket cannot be staged directly",
			);
		}
		const abs = resolve(rawPath);
		if (PROTECTED_SYSTEM_PATHS.has(abs)) {
			throw new AppError(
				"ValidationError",
				`Refusing to stage protected system path: ${abs}`,
			);
		}
		const userHome = resolve(resolveUserHome());
		const xdgTrash = resolve(resolveDesktopXdgTrashDir());
		const pruneTrash = resolve(this.ensureTrashRoot());
		if (
			abs === userHome ||
			abs === xdgTrash ||
			abs.startsWith(`${xdgTrash}/`) ||
			abs === pruneTrash ||
			abs.startsWith(`${pruneTrash}/`)
		) {
			throw new AppError(
				"ValidationError",
				`Refusing to stage protected user/trash root: ${abs}`,
			);
		}
		// Never touch sensitive user config/key directories from Storage/Cleaner staging.
		const forbiddenSubdirs = [
			join(userHome, ".config"),
			join(userHome, ".ssh"),
			join(userHome, ".gnupg"),
		];
		for (const protectedSub of forbiddenSubdirs) {
			if (abs === protectedSub || abs.startsWith(`${protectedSub}/`)) {
				throw new AppError(
					"ValidationError",
					`Refusing to touch protected user directory: ${abs}`,
				);
			}
		}

		// Canonicalize parent directory ONLY; inspect leaf with lstat so symlinks stay symlinks.
		const parentDir = dirname(abs);
		if (!existsSync(parentDir)) {
			throw new AppError("NotFound", `Parent directory missing: ${parentDir}`);
		}
		const canonicalParent = realpathSync(parentDir);
		const canonicalLeaf = join(canonicalParent, basename(abs));
		for (const sysPrefix of [
			"/bin",
			"/boot",
			"/dev",
			"/etc",
			"/lib",
			"/lib64",
			"/proc",
			"/root",
			"/run",
			"/sbin",
			"/sys",
			"/usr",
			"/var",
		]) {
			if (
				canonicalLeaf === sysPrefix ||
				canonicalLeaf.startsWith(`${sysPrefix}/`)
			) {
				throw new AppError(
					"ValidationError",
					`Resolved path enters protected system tree: ${canonicalLeaf}`,
				);
			}
		}

		let st: TrashStatLike;
		try {
			st = this.lstat(canonicalLeaf);
		} catch {
			throw new AppError("NotFound", `Target not found: ${canonicalLeaf}`);
		}

		const measured = measureEntrySize(canonicalLeaf, this.lstat);
		return {
			canonicalPath: canonicalLeaf,
			isDir: measured.isDir,
			bytes: measured.bytes,
			itemCount: measured.itemCount,
			dev: Number(st.dev),
			ino: Number(st.ino),
			mode: Number(st.mode),
		};
	}

	preflightPaths(
		paths: string[],
		opts: { confirmLargeCrossFs?: boolean } = {},
	): {
		validated: Array<{
			canonicalPath: string;
			isDir: boolean;
			bytes: number;
			itemCount: number;
			dev: number;
			ino: number;
			mode: number;
		}>;
		crossFsBytes: number;
		trashRoot: string;
	} {
		const trashRoot = this.ensureTrashRoot();
		const trashRootStat = this.lstat(trashRoot);
		const trashDev = Number(trashRootStat.dev);
		const validated = paths.map((p) => this.validateSafeUserTarget(p));
		const crossFsBytes = validated
			.filter((v) => v.dev !== trashDev)
			.reduce((sum, v) => sum + v.bytes, 0);

		if (crossFsBytes > 0) {
			const avail = this.availableBytes(trashRoot);
			if (avail < crossFsBytes + EXDEV_HEADROOM_BYTES) {
				throw new AppError(
					"LowSpace",
					"Insufficient free space in Prune Staging Trash (requires >= 500 MB headroom)",
				);
			}
			if (
				crossFsBytes > EXDEV_CONFIRM_THRESHOLD_BYTES &&
				!opts.confirmLargeCrossFs
			) {
				throw new AppError(
					"ValidationError",
					`Cross-filesystem move exceeds 1 GB (${crossFsBytes} bytes); explicit confirmation required`,
					undefined,
					true,
					{ kind: "confirmLargeCrossFs", crossFsBytes },
				);
			}
		}

		return { validated, crossFsBytes, trashRoot };
	}

	stagePaths(
		jobId: string,
		domain: DomainId,
		paths: string[],
		opts: { confirmLargeCrossFs?: boolean } = {},
	): { stagedItems: TrashItemDto[]; totalBytes: number } {
		const now = Date.now();
		const expiresAt = now + DEFAULT_EXPIRY_MS;
		const { validated, trashRoot } = this.preflightPaths(paths, opts);

		const stagedItems: TrashItemDto[] = [];
		let totalBytes = 0;

		for (const target of validated) {
			const id = `tr_${randomUUID().slice(0, 12)}`;
			const stagedPath = join(
				trashRoot,
				`${id}__${basename(target.canonicalPath)}`,
			);

			this.db.insertTrashItem({
				id,
				jobId,
				originalPath: target.canonicalPath,
				stagedPath,
				sizeBytes: target.bytes,
				isDir: target.isDir,
				itemCount: target.itemCount,
				dev: target.dev,
				ino: target.ino,
				mode: target.mode,
				status: "staging",
				createdAt: now,
				expiresAt,
			});

			let usedExdev = false;
			try {
				renameSync(target.canonicalPath, stagedPath);
			} catch (err) {
				const code = (err as NodeJS.ErrnoException).code;
				if (code !== "EXDEV") {
					this.db.updateTrashItemStatus(id, "failed", Date.now());
					throw err;
				}
				usedExdev = true;
			}

			if (usedExdev) {
				const availNow = this.availableBytes(trashRoot);
				if (availNow < target.bytes + EXDEV_HEADROOM_BYTES) {
					this.db.updateTrashItemStatus(id, "failed", Date.now());
					throw new AppError(
						"LowSpace",
						"Insufficient free headroom during EXDEV staging",
					);
				}
				// Phase 1: copy preserving symlinks (dereference: false) without overwriting.
				cpSync(target.canonicalPath, stagedPath, {
					recursive: target.isDir,
					dereference: false,
					preserveTimestamps: true,
					errorOnExist: true,
				});
				fsyncDirectoryBestEffort(trashRoot);
				// Phase 2: mark 'copied' before removing source so crash preserves user files.
				this.db.updateTrashItemStatus(id, "copied", null);
				rmSync(target.canonicalPath, { recursive: target.isDir, force: false });
			}

			this.db.updateTrashItemStatus(id, "staged", null);
			totalBytes += target.bytes;
			stagedItems.push({
				id,
				jobId,
				originalPath: target.canonicalPath,
				stagedPath,
				sizeBytes: target.bytes,
				isDir: target.isDir,
				itemCount: target.itemCount,
				status: "staged",
				createdAt: now,
				expiresAt,
				resolvedAt: null,
			});
		}

		if (stagedItems.length > 0) {
			this.db.recordActionHistory({
				id: `act_${randomUUID().slice(0, 12)}`,
				jobId,
				domain,
				actionType: "trash_stage",
				summary: `Staged ${stagedItems.length} item(s) to Prune Staging Trash`,
				bytesDelta: totalBytes,
				rollbackRef: stagedItems.map((i) => i.id).join(","),
				inspector: {
					paths: stagedItems.map((i) => i.originalPath),
					accountingBasis: "allocated",
					timestamp: now,
					jobId,
				},
				status: "succeeded",
				createdAt: now,
			});
			this.publishUpdated();
		}

		return { stagedItems, totalBytes };
	}

	restoreItems(
		jobId: string,
		ids: string[],
	): { restoredCount: number; restoredPaths: string[] } {
		const idSet = new Set(ids);
		const candidates = this.db
			.listTrashItems(false)
			.filter((i) => idSet.has(i.id) && i.status === "staged");
		if (candidates.length === 0) {
			throw new AppError("NotFound", "No matching staged trash items found");
		}

		const now = Date.now();
		const restoredPaths: string[] = [];

		for (const item of candidates) {
			if (!existsSync(item.stagedPath)) {
				this.db.updateTrashItemStatus(item.id, "missing", now);
				continue;
			}
			const parent = dirname(item.originalPath);
			mkdirSync(parent, { recursive: true });

			let dest = item.originalPath;
			if (existsSync(dest)) {
				const stamp = new Date(now)
					.toISOString()
					.replace(/[-:T]/g, "")
					.slice(0, 15);
				dest = `${item.originalPath}.restored-${stamp}`;
			}

			try {
				renameSync(item.stagedPath, dest);
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
					throw err;
				}
				cpSync(item.stagedPath, dest, {
					recursive: item.isDir,
					dereference: false,
					preserveTimestamps: true,
					errorOnExist: true,
				});
				fsyncDirectoryBestEffort(parent);
				rmSync(item.stagedPath, { recursive: true, force: false });
			}

			this.db.updateTrashItemStatus(item.id, "restored", now);
			restoredPaths.push(dest);
		}

		this.db.recordActionHistory({
			id: `act_${randomUUID().slice(0, 12)}`,
			jobId,
			domain: "cleaner",
			actionType: "trash_restore",
			summary: `Restored ${restoredPaths.length} item(s) from Prune Staging Trash`,
			bytesDelta: 0,
			rollbackRef: null,
			inspector: {
				paths: restoredPaths,
				accountingBasis: "allocated",
				timestamp: now,
				jobId,
			},
			status: "succeeded",
			createdAt: now,
		});
		this.publishUpdated();

		return { restoredCount: restoredPaths.length, restoredPaths };
	}

	purgeItems(
		jobId: string,
		ids: string[],
	): { purgedCount: number; purgedBytes: number } {
		const idSet = new Set(ids);
		const candidates = this.db
			.listTrashItems(false)
			.filter((i) => idSet.has(i.id) && i.status === "staged");
		if (candidates.length === 0) {
			throw new AppError("NotFound", "No matching staged trash items to purge");
		}

		const now = Date.now();
		let purgedCount = 0;
		let purgedBytes = 0;

		for (const item of candidates) {
			rmSync(item.stagedPath, { recursive: true, force: true });
			this.db.updateTrashItemStatus(item.id, "purged", now);
			purgedCount += 1;
			purgedBytes += item.sizeBytes;
		}

		this.db.recordActionHistory({
			id: `act_${randomUUID().slice(0, 12)}`,
			jobId,
			domain: "cleaner",
			actionType: "trash_purge",
			summary: `Permanently purged ${purgedCount} item(s) from Prune Staging Trash`,
			bytesDelta: -purgedBytes,
			rollbackRef: null,
			inspector: {
				paths: candidates.map((c) => c.originalPath),
				accountingBasis: "allocated",
				timestamp: now,
				jobId,
			},
			status: "succeeded",
			createdAt: now,
		});
		this.publishUpdated();

		return { purgedCount, purgedBytes };
	}

	private publishUpdated(): void {
		const active = this.db.listTrashItems(false);
		const totalBytes = active.reduce((s, item) => s + item.sizeBytes, 0);
		this.bus.publishTrashUpdated(active.length, totalBytes);
	}
}
