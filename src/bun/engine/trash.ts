/**
 * @file trash.ts
 * @description Safe XDG/Prune staging trash service (`TrashService`) with canonical path guards, OSTree `/var/home` support, and cross-FS confirmation.
 * @architecture Engine-layer filesystem service in `src/bun/engine/` persisting metadata in `PruneDatabase` and notifying `EngineEventBus`.
 * @agent_note Never allow staging protected system paths or symlinks; cross-filesystem moves over 1 GB require `confirmLargeCrossFs`.
 */

import { randomUUID } from "node:crypto";
import {
	type CopySyncOptions,
	chmodSync,
	closeSync,
	cpSync,
	fsyncSync,
	lstatSync,
	mkdirSync,
	openSync,
	type RmOptions,
	readdirSync,
	realpathSync,
	renameSync,
	rmSync,
	type Stats,
	statfsSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { AppError, assertNonEmptyPath } from "#shared/errors.ts";
import type {
	DomainId,
	JobSubmitResult,
	TrashItemDto,
	TrashItemStatus,
} from "#shared/schemas/system.ts";
import {
	type PruneDatabase,
	resolvePruneDataDir,
	resolveTrashRetentionMs,
} from "./db";
import type { EngineEventBus } from "./event-bus";
import type { JobSupervisor } from "./jobs";

const EXDEV_HEADROOM_BYTES = 500 * 1024 * 1024; // 500 MB
const EXDEV_CONFIRM_THRESHOLD_BYTES = 1024 * 1024 * 1024; // 1 GB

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
	"/var/home",
]);

const PROTECTED_SYSTEM_PREFIXES = [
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
] as const;

interface SafeTargetRoots {
	userHome: string;
	xdgTrash: string;
	pruneDataDir: string;
	pruneTrash: string;
}

function isSameOrDescendant(candidate: string, root: string): boolean {
	if (root === "/") {
		return candidate.startsWith("/");
	}
	return candidate === root || candidate.startsWith(`${root}/`);
}

function isStrictAncestor(candidate: string, target: string): boolean {
	if (candidate === "/") {
		return target !== "/";
	}
	return target.startsWith(`${candidate}/`);
}

function resolvePruneTrashDir(): string {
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
	exists?: (path: string) => boolean;
	realpath?: (path: string) => string;
	availableBytes?: (dirPath: string) => number;
	rename?: (oldPath: string, newPath: string) => void;
	cp?: (src: string, dest: string, opts?: CopySyncOptions) => void;
	rm?: (path: string, opts?: RmOptions) => void;
	now?: () => number;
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

function throwIfAborted(
	signal?: AbortSignal,
	action = "Trash operation",
): void {
	if (signal?.aborted) {
		throw new AppError("Cancelled", `${action} cancelled`);
	}
}

function resolveErrorHistoryStatus(err: unknown): "cancelled" | "failed" {
	return err instanceof AppError && err.code === "Cancelled"
		? "cancelled"
		: "failed";
}

export class TrashService {
	private readonly db: PruneDatabase;
	private readonly bus: EngineEventBus;
	private readonly lstat: (path: string) => TrashStatLike;
	private readonly exists: (path: string) => boolean;
	private readonly realpath: (path: string) => string;
	private readonly availableBytes: (dirPath: string) => number;
	private readonly rename: (oldPath: string, newPath: string) => void;
	private readonly cp: (
		src: string,
		dest: string,
		opts?: CopySyncOptions,
	) => void;
	private readonly rm: (path: string, opts?: RmOptions) => void;
	private readonly now: () => number;

	constructor(
		db: PruneDatabase,
		bus: EngineEventBus,
		probes: TrashFsProbes = {},
	) {
		this.db = db;
		this.bus = bus;
		this.lstat = probes.lstat ?? lstatSync;
		this.exists =
			probes.exists ??
			((targetPath: string) => {
				try {
					this.lstat(targetPath);
					return true;
				} catch {
					return false;
				}
			});
		this.realpath = probes.realpath ?? realpathSync;
		this.availableBytes = probes.availableBytes ?? getAvailableBytes;
		this.rename = probes.rename ?? renameSync;
		this.cp = probes.cp ?? cpSync;
		this.rm = probes.rm ?? rmSync;
		this.now = probes.now ?? Date.now;
	}

	/** Reconcile incomplete staging/copied trash rows left behind by an abrupt exit. */
	reconcileOnStartup(): {
		missingTrashItems: number;
		recoveredTrashItems: number;
		cleanedPartialStaging: number;
	} {
		const now = this.now();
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
			const origExists = this.exists(row.originalPath);
			const stagedExists = this.exists(row.stagedPath);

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
					this.rm(row.stagedPath, { recursive: true, force: true });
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

	/** Purge expired 'staged' trash items according to `settings.trashAutoPurge`. */
	purgeExpired(now: number = this.now()): {
		purgedCount: number;
		purgedBytes: number;
	} {
		const retentionMs = resolveTrashRetentionMs(
			this.db.getSettings().trashAutoPurge,
		);
		if (retentionMs === null) {
			return { purgedCount: 0, purgedBytes: 0 };
		}

		const candidates = this.db
			.listTrashItems(false)
			.filter(
				(item) =>
					item.status === "staged" &&
					((item.expiresAt > 0 && item.expiresAt <= now) ||
						item.createdAt + retentionMs <= now),
			);
		if (candidates.length === 0) {
			return { purgedCount: 0, purgedBytes: 0 };
		}

		let purgedCount = 0;
		let purgedBytes = 0;
		const purgedPaths: string[] = [];
		let actionStatus: "succeeded" | "failed" = "succeeded";

		try {
			for (const item of candidates) {
				this.rm(item.stagedPath, { recursive: true, force: true });
				this.db.updateTrashItemStatus(item.id, "purged", now);
				purgedCount += 1;
				purgedBytes += item.sizeBytes;
				purgedPaths.push(item.originalPath);
			}
		} catch (err) {
			actionStatus = "failed";
			throw err;
		} finally {
			if (purgedCount > 0) {
				this.db.recordActionHistory({
					id: `act_${randomUUID().slice(0, 12)}`,
					jobId: null,
					domain: "cleaner",
					actionType: "trash_purge",
					summary: `Auto-purged ${purgedCount} expired item(s) from Prune Staging Trash`,
					bytesDelta: -purgedBytes,
					rollbackRef: null,
					inspector: {
						paths: purgedPaths,
						accountingBasis: "allocated",
						timestamp: now,
					},
					status: actionStatus,
					createdAt: now,
				});
				this.publishUpdated();
			}
		}

		return { purgedCount, purgedBytes };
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
				const res = this.restoreItems(ctx.jobId, ids, { signal: ctx.signal });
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
				const res = this.purgeItems(ctx.jobId, ids, { signal: ctx.signal });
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

	private canonicalizePath(targetPath: string): string {
		const abs = resolve(targetPath);
		const tail: string[] = [];
		let cur = abs;
		while (true) {
			if (this.exists(cur)) {
				try {
					const resolvedBase = this.realpath(cur);
					return tail.length > 0 ? join(resolvedBase, ...tail) : resolvedBase;
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
						return tail.length > 0 ? join(cur, ...tail) : cur;
					}
					// Dangling symlink: walk up to resolve its parent instead.
				}
			}
			const parent = dirname(cur);
			if (parent === cur) {
				return tail.length > 0 ? join(cur, ...tail) : cur;
			}
			tail.unshift(basename(cur));
			cur = parent;
		}
	}

	private assertSafeCandidatePath(
		candidate: string,
		roots: SafeTargetRoots,
	): void {
		if (PROTECTED_SYSTEM_PATHS.has(candidate)) {
			throw new AppError(
				"ValidationError",
				`Refusing to stage protected system path: ${candidate}`,
			);
		}
		if (candidate === roots.userHome) {
			throw new AppError(
				"ValidationError",
				`Refusing to stage protected user/trash root: ${candidate}`,
			);
		}
		for (const protectedRoot of [
			roots.xdgTrash,
			roots.pruneDataDir,
			roots.pruneTrash,
		]) {
			if (
				isSameOrDescendant(candidate, protectedRoot) ||
				isStrictAncestor(candidate, protectedRoot)
			) {
				throw new AppError(
					"ValidationError",
					`Refusing to stage protected user/trash root: ${candidate}`,
				);
			}
		}
		// Never touch sensitive user config/key directories from Storage/Cleaner staging.
		const forbiddenSubdirs = [
			join(roots.userHome, ".config"),
			join(roots.userHome, ".ssh"),
			join(roots.userHome, ".gnupg"),
		];
		for (const protectedSub of forbiddenSubdirs) {
			if (isSameOrDescendant(candidate, protectedSub)) {
				throw new AppError(
					"ValidationError",
					`Refusing to touch protected user directory: ${candidate}`,
				);
			}
		}
		for (const sysPrefix of PROTECTED_SYSTEM_PREFIXES) {
			// Fedora Silverblue/OSTree mounts user homes under /var/home; exempt only /var/home/* here.
			if (sysPrefix === "/var" && candidate.startsWith("/var/home/")) {
				continue;
			}
			if (isSameOrDescendant(candidate, sysPrefix)) {
				throw new AppError(
					"ValidationError",
					`Resolved path enters protected system tree: ${candidate}`,
				);
			}
		}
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
		assertNonEmptyPath(rawPath, "Target path");
		if (rawPath.includes("#other")) {
			throw new AppError(
				"ValidationError",
				"Synthetic 'Other' treemap bucket cannot be staged directly",
			);
		}
		const abs = resolve(rawPath);
		const rawRoots: SafeTargetRoots = {
			userHome: resolve(resolveUserHome()),
			xdgTrash: resolve(resolveDesktopXdgTrashDir()),
			pruneDataDir: resolve(resolvePruneDataDir()),
			pruneTrash: resolve(resolvePruneTrashDir()),
		};
		this.assertSafeCandidatePath(abs, rawRoots);

		// Canonicalize parent directory ONLY; inspect leaf with lstat so symlinks stay symlinks.
		const parentDir = dirname(abs);
		if (!this.exists(parentDir)) {
			throw new AppError("NotFound", `Parent directory missing: ${parentDir}`);
		}
		let canonicalParent: string;
		try {
			canonicalParent = this.realpath(parentDir);
		} catch (err) {
			const code = (err as NodeJS.ErrnoException).code;
			if (code === "ENOENT" || code === "ENOTDIR") {
				throw new AppError(
					"NotFound",
					`Parent directory missing: ${parentDir}`,
				);
			}
			if (code === "ELOOP") {
				throw new AppError(
					"ValidationError",
					`Too many levels of symbolic links resolving parent: ${parentDir}`,
				);
			}
			throw err;
		}
		const canonicalLeaf = join(canonicalParent, basename(abs));
		const canonicalRoots: SafeTargetRoots = {
			userHome: this.canonicalizePath(rawRoots.userHome),
			xdgTrash: this.canonicalizePath(rawRoots.xdgTrash),
			pruneDataDir: this.canonicalizePath(rawRoots.pruneDataDir),
			pruneTrash: this.canonicalizePath(rawRoots.pruneTrash),
		};
		this.assertSafeCandidatePath(canonicalLeaf, canonicalRoots);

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
		if (!Array.isArray(paths) || paths.length === 0) {
			throw new AppError("ValidationError", "At least one path is required");
		}
		const validated = paths.map((p) => this.validateSafeUserTarget(p));
		const trashRoot = this.ensureTrashRoot();
		const trashRootStat = this.lstat(trashRoot);
		const trashDev = Number(trashRootStat.dev);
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
		opts: {
			confirmLargeCrossFs?: boolean;
			signal?: AbortSignal;
			onItemStaged?: (item: TrashItemDto) => void;
		} = {},
	): { stagedItems: TrashItemDto[]; totalBytes: number } {
		const now = this.now();
		const retentionMs = resolveTrashRetentionMs(
			this.db.getSettings().trashAutoPurge,
		);
		const expiresAt = retentionMs === null ? 0 : now + retentionMs;
		const { validated, trashRoot } = this.preflightPaths(paths, opts);

		const stagedItems: TrashItemDto[] = [];
		let totalBytes = 0;
		let actionStatus: "succeeded" | "failed" | "cancelled" = "succeeded";

		const markStaged = (
			target: (typeof validated)[number],
			id: string,
			stagedPath: string,
		) => {
			this.db.updateTrashItemStatus(id, "staged", null);
			totalBytes += target.bytes;
			const stagedItem: TrashItemDto = {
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
			};
			stagedItems.push(stagedItem);
			opts.onItemStaged?.(stagedItem);
		};

		try {
			for (const target of validated) {
				throwIfAborted(opts.signal, "Trash staging");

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
					this.rename(target.canonicalPath, stagedPath);
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (code !== "EXDEV") {
						this.db.updateTrashItemStatus(id, "failed", this.now());
						throw err;
					}
					usedExdev = true;
				}

				if (usedExdev) {
					const availNow = this.availableBytes(trashRoot);
					if (availNow < target.bytes + EXDEV_HEADROOM_BYTES) {
						this.db.updateTrashItemStatus(id, "failed", this.now());
						throw new AppError(
							"LowSpace",
							"Insufficient free headroom during EXDEV staging",
						);
					}
					// Phase 1: copy preserving symlinks (dereference: false) without overwriting.
					try {
						this.cp(target.canonicalPath, stagedPath, {
							recursive: target.isDir,
							dereference: false,
							preserveTimestamps: true,
							errorOnExist: true,
						});
					} catch (cpErr) {
						try {
							this.rm(stagedPath, { recursive: true, force: true });
						} catch {
							// Best-effort cleanup of partial staged copy.
						}
						this.db.updateTrashItemStatus(id, "failed", this.now());
						throw cpErr;
					}
					fsyncDirectoryBestEffort(trashRoot);
					// Phase 2: mark 'copied' before removing source so crash preserves user files.
					this.db.updateTrashItemStatus(id, "copied", null);
					try {
						this.rm(target.canonicalPath, {
							recursive: target.isDir,
							force: false,
						});
					} catch (rmErr) {
						if (!target.isDir && this.exists(target.canonicalPath)) {
							try {
								this.rm(stagedPath, { recursive: true, force: true });
							} catch {
								// Best-effort cleanup when original file remains intact.
							}
							this.db.updateTrashItemStatus(id, "failed", this.now());
						} else {
							// Directory partial unlink or already-unlinked file: preserve staged copy.
							markStaged(target, id, stagedPath);
						}
						throw rmErr;
					}
				}

				markStaged(target, id, stagedPath);
			}
		} catch (err) {
			actionStatus = resolveErrorHistoryStatus(err);
			throw err;
		} finally {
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
					status: actionStatus,
					createdAt: now,
				});
				this.publishUpdated();
			}
		}

		return { stagedItems, totalBytes };
	}

	private resolveRestoreDestination(
		originalPath: string,
		timestampMs: number,
		reserved: Set<string>,
	): string {
		if (!reserved.has(originalPath) && !this.exists(originalPath)) {
			reserved.add(originalPath);
			return originalPath;
		}
		const stamp = new Date(timestampMs)
			.toISOString()
			.replace(/[-:T]/g, "")
			.slice(0, 14);
		const base = `${originalPath}.restored-${stamp}`;
		let dest = base;
		let suffix = 2;
		while (reserved.has(dest) || this.exists(dest)) {
			dest = `${base}-${suffix}`;
			suffix += 1;
		}
		reserved.add(dest);
		return dest;
	}

	restoreItems(
		jobId: string,
		ids: string[],
		opts: { signal?: AbortSignal } = {},
	): { restoredCount: number; restoredPaths: string[] } {
		const idSet = new Set(ids);
		const candidates = this.db
			.listTrashItems(false)
			.filter((i) => idSet.has(i.id) && i.status === "staged");
		if (candidates.length === 0) {
			throw new AppError("NotFound", "No matching staged trash items found");
		}

		const reservedDests = new Set<string>();
		let latestNow = 0;
		const restoredPaths: string[] = [];
		let missingCount = 0;
		let actionStatus: "succeeded" | "failed" | "cancelled" = "succeeded";

		try {
			for (const item of candidates) {
				throwIfAborted(opts.signal, "Trash restore");

				const itemNow = this.now();
				latestNow = itemNow;

				if (!this.exists(item.stagedPath)) {
					this.db.updateTrashItemStatus(item.id, "missing", itemNow);
					missingCount += 1;
					continue;
				}
				const parent = dirname(item.originalPath);
				mkdirSync(parent, { recursive: true });

				const dest = this.resolveRestoreDestination(
					item.originalPath,
					itemNow,
					reservedDests,
				);

				try {
					this.rename(item.stagedPath, dest);
				} catch (err) {
					if ((err as NodeJS.ErrnoException).code !== "EXDEV") {
						throw err;
					}
					try {
						this.cp(item.stagedPath, dest, {
							recursive: item.isDir,
							dereference: false,
							preserveTimestamps: true,
							errorOnExist: true,
						});
					} catch (cpErr) {
						try {
							this.rm(dest, { recursive: true, force: true });
						} catch {
							// Best-effort cleanup of partial destination; keep stagedPath intact.
						}
						throw cpErr;
					}
					fsyncDirectoryBestEffort(parent);
					this.rm(item.stagedPath, { recursive: true, force: false });
				}

				this.db.updateTrashItemStatus(item.id, "restored", itemNow);
				restoredPaths.push(dest);
			}
		} catch (err) {
			actionStatus = resolveErrorHistoryStatus(err);
			throw err;
		} finally {
			if (restoredPaths.length > 0) {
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
						timestamp: latestNow,
						jobId,
					},
					status: actionStatus,
					createdAt: latestNow,
				});
			}
			if (restoredPaths.length > 0 || missingCount > 0) {
				this.publishUpdated();
			}
		}

		return { restoredCount: restoredPaths.length, restoredPaths };
	}

	purgeItems(
		jobId: string,
		ids: string[],
		opts: {
			signal?: AbortSignal;
			onItemPurged?: (item: TrashItemDto) => void;
		} = {},
	): { purgedCount: number; purgedBytes: number } {
		const idSet = new Set(ids);
		const candidates = this.db
			.listTrashItems(false)
			.filter((i) => idSet.has(i.id) && i.status === "staged");
		if (candidates.length === 0) {
			throw new AppError("NotFound", "No matching staged trash items to purge");
		}

		const now = this.now();
		let purgedCount = 0;
		let purgedBytes = 0;
		const purgedPaths: string[] = [];
		let actionStatus: "succeeded" | "failed" | "cancelled" = "succeeded";

		try {
			for (const item of candidates) {
				throwIfAborted(opts.signal, "Trash purge");

				this.rm(item.stagedPath, { recursive: true, force: true });
				this.db.updateTrashItemStatus(item.id, "purged", now);
				purgedCount += 1;
				purgedBytes += item.sizeBytes;
				purgedPaths.push(item.originalPath);
				opts.onItemPurged?.({
					...item,
					status: "purged",
					resolvedAt: now,
				});
			}
		} catch (err) {
			actionStatus = resolveErrorHistoryStatus(err);
			throw err;
		} finally {
			if (purgedCount > 0) {
				this.db.recordActionHistory({
					id: `act_${randomUUID().slice(0, 12)}`,
					jobId,
					domain: "cleaner",
					actionType: "trash_purge",
					summary: `Permanently purged ${purgedCount} item(s) from Prune Staging Trash`,
					bytesDelta: -purgedBytes,
					rollbackRef: null,
					inspector: {
						paths: purgedPaths,
						accountingBasis: "allocated",
						timestamp: now,
						jobId,
					},
					status: actionStatus,
					createdAt: now,
				});
				this.publishUpdated();
			}
		}

		return { purgedCount, purgedBytes };
	}

	private publishUpdated(): void {
		const active = this.db.listTrashItems(false);
		const totalBytes = active.reduce((s, item) => s + item.sizeBytes, 0);
		this.bus.publishTrashUpdated(active.length, totalBytes);
	}
}
