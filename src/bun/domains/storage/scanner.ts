/**
 * @file scanner.ts
 * @description Concurrent filesystem tree scanner that computes allocated/apparent disk usage, large files, and mount boundaries.
 * @architecture Storage domain adapter invoked by `StorageService.startScan` with bounded concurrency and delta progress callbacks.
 * @agent_note Respects excluded mounts, manual FUSE guards, and Btrfs snapshot directories; never crosses into virtual filesystems like `/proc` or `/sys`.
 */

import type { Dirent, Stats } from "node:fs";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { AppError, assertNonEmptyPath } from "#shared/errors.ts";
import type { LargeFileEntry, StorageNode } from "#shared/schemas/storage.ts";
import type { MountInfoEntry } from "#shared/schemas/system.ts";
import type { StorageScanOptions, StorageScanOutput } from "./types";

const DEFAULT_CONCURRENCY = 24;
const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_TOP_N = 40;
const DEFAULT_LARGE_FILE_MIN = 50 * 1024 * 1024; // 50 MB
const SNAPSHOT_DIR_NAMES = new Set([
	".snapshots",
	"timeshift-btrfs",
	"@snapshots",
]);

interface MutableNode {
	name: string;
	path: string;
	sizeBytes: number;
	apparentBytes: number;
	itemCount: number;
	isDir: boolean;
	isSubvolume: boolean;
	children: MutableNode[];
}

function isSnapshotSubvol(path: string, mount?: MountInfoEntry): boolean {
	const base = basename(path);
	if (SNAPSHOT_DIR_NAMES.has(base)) return true;
	if (mount?.subvolume && /snapshot/i.test(mount.subvolume)) return true;
	return false;
}

function findMatchingMount(
	targetPath: string,
	entries: MountInfoEntry[],
): MountInfoEntry | undefined {
	let best: MountInfoEntry | undefined;
	for (const entry of entries) {
		if (
			targetPath === entry.mountPoint ||
			(entry.mountPoint !== "/" &&
				targetPath.startsWith(`${entry.mountPoint}/`)) ||
			entry.mountPoint === "/"
		) {
			if (!best || entry.mountPoint.length > best.mountPoint.length) {
				best = entry;
			}
		}
	}
	return best;
}

/**
 * Resolves the most specific active mount entry covering `targetPath` across normal and excluded mounts.
 * @param targetPath - Filesystem path to match against mount points.
 * @param mounts - Included host mounts.
 * @param excludedMounts - Excluded or virtual mounts.
 * @returns The longest-prefix matching mount entry, or `undefined` if none match.
 */
export function findActiveMount(
	targetPath: string,
	mounts: MountInfoEntry[],
	excludedMounts: MountInfoEntry[],
): MountInfoEntry | undefined {
	const excludedMatch = findMatchingMount(targetPath, excludedMounts);
	const normalMatch = findMatchingMount(targetPath, mounts);
	return excludedMatch &&
		(!normalMatch ||
			excludedMatch.mountPoint.length >= normalMatch.mountPoint.length)
		? excludedMatch
		: normalMatch;
}

function assertMountAllowed(
	targetPath: string,
	mounts: MountInfoEntry[],
	excludedMounts: MountInfoEntry[],
	allowManualFuse?: boolean,
): MountInfoEntry | undefined {
	const activeMount = findActiveMount(targetPath, mounts, excludedMounts);

	if (activeMount && activeMount.classification === "excluded") {
		throw new AppError(
			"ValidationError",
			`Refusing to scan excluded mount '${activeMount.mountPoint}' (${activeMount.excludeReason ?? activeMount.fsType})`,
		);
	}
	if (
		activeMount &&
		activeMount.classification === "manual-fuse" &&
		!allowManualFuse
	) {
		throw new AppError(
			"ValidationError",
			`Mount '${activeMount.mountPoint}' is manual-only (fuseblk); confirm manual scan to proceed`,
		);
	}

	return activeMount;
}

function collapseTree(
	node: MutableNode,
	depth: number,
	maxDepth: number,
	topN: number,
): StorageNode {
	const sortedChildren = [...node.children].sort(
		(a, b) => b.sizeBytes - a.sizeBytes,
	);

	let children: StorageNode[] | undefined;
	if (node.isDir && depth < maxDepth && sortedChildren.length > 0) {
		const kept = sortedChildren.slice(0, topN);
		const rest = sortedChildren.slice(topN);
		children = kept.map((child) =>
			collapseTree(child, depth + 1, maxDepth, topN),
		);
		if (rest.length > 0) {
			let otherBytes = 0;
			let otherApparent = 0;
			let otherCount = 0;
			for (const r of rest) {
				otherBytes += r.sizeBytes;
				otherApparent += r.apparentBytes;
				otherCount += r.itemCount;
			}
			children.push({
				name: `Other (${rest.length} items)`,
				path: `${node.path}#other`,
				sizeBytes: otherBytes,
				apparentBytes: otherApparent,
				itemCount: otherCount,
				isDir: true,
				isSyntheticOther: true,
			});
		}
	}

	return {
		name: node.name,
		path: node.path,
		sizeBytes: node.sizeBytes,
		apparentBytes: node.apparentBytes,
		itemCount: node.itemCount,
		isDir: node.isDir,
		isSubvolume: node.isSubvolume || undefined,
		children,
	};
}

function insertLargeFile(
	list: LargeFileEntry[],
	entry: LargeFileEntry,
	cap = 100,
): void {
	if (list.length < cap) {
		list.push(entry);
		list.sort((a, b) => b.sizeBytes - a.sizeBytes);
		return;
	}
	const last = list[list.length - 1];
	if (last && entry.sizeBytes > last.sizeBytes) {
		list[list.length - 1] = entry;
		list.sort((a, b) => b.sizeBytes - a.sizeBytes);
	}
}

/**
 * Runs a bounded-concurrency storage scan from `options.rootPath` and returns tree insights and large files.
 * @param options - Scan configuration, mount lists, abort signal, and optional filesystem overrides.
 * @returns Aggregated storage tree, byte totals, large file list, and scan timing.
 */
export async function runStorageScan(
	opts: StorageScanOptions,
): Promise<StorageScanOutput> {
	assertNonEmptyPath(opts.rootPath, "Scan root path");
	const resolvedRoot = resolve(opts.rootPath);
	const maxDepth = opts.maxDepth ?? DEFAULT_MAX_DEPTH;
	const topN = opts.topN ?? DEFAULT_TOP_N;
	const largeMin = opts.largeFileMinBytes ?? DEFAULT_LARGE_FILE_MIN;
	const startMs = Date.now();
	const realpathFn = opts.realpath ?? realpath;
	const lstatFn = opts.lstat ?? lstat;
	const readdirFn =
		opts.readdir ??
		((dirPath: string, options: { withFileTypes: true }) =>
			readdir(dirPath, options));

	// Enforce excluded / manual-fuse mount boundary policy pre-FS, then re-verify after symlink resolution.
	let activeMount = assertMountAllowed(
		resolvedRoot,
		opts.mounts,
		opts.excludedMounts,
		opts.allowManualFuse,
	);

	let rootPath: string;
	try {
		rootPath = await realpathFn(resolvedRoot);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			throw new AppError(
				"NotFound",
				`Root path does not exist: ${resolvedRoot}`,
			);
		}
		if (code === "ELOOP") {
			throw new AppError(
				"ValidationError",
				`Symlink loop resolving root path: ${resolvedRoot}`,
			);
		}
		throw err;
	}

	if (rootPath !== resolvedRoot) {
		activeMount = assertMountAllowed(
			rootPath,
			opts.mounts,
			opts.excludedMounts,
			opts.allowManualFuse,
		);
	}

	let rootStat: Stats;
	try {
		rootStat = await lstatFn(rootPath);
	} catch (err) {
		const code = (err as NodeJS.ErrnoException).code;
		if (code === "ENOENT" || code === "ENOTDIR") {
			throw new AppError("NotFound", `Root path does not exist: ${rootPath}`);
		}
		throw err;
	}
	if (!rootStat.isDirectory()) {
		throw new AppError(
			"ValidationError",
			`Root path is not a directory: ${rootPath}`,
		);
	}

	const excludedPoints = new Set(
		opts.excludedMounts
			.filter(
				(m) =>
					!(
						opts.allowManualFuse &&
						m.classification === "manual-fuse" &&
						m.mountPoint === activeMount?.mountPoint
					),
			)
			.map((m) => m.mountPoint),
	);

	const mountByPath = new Map(opts.mounts.map((m) => [m.mountPoint, m]));
	const btrfsSubvolsSeen = new Set<string>();
	let btrfsSnapshotsActive = false;

	const rootNode: MutableNode = {
		name: basename(rootPath) || rootPath,
		path: rootPath,
		sizeBytes: 0,
		apparentBytes: 0,
		itemCount: 0,
		isDir: true,
		isSubvolume:
			activeMount?.normalizedFs === "btrfs" && Boolean(activeMount.subvolume),
		children: [],
	};
	if (rootNode.isSubvolume) {
		btrfsSubvolsSeen.add(rootPath);
	}

	const seenHardlinks = new Set<string>();
	const largeFiles: LargeFileEntry[] = [];
	let eaccesCount = 0;
	let scannedFiles = 0;
	let lastDeltaAt = 0;

	interface QueueTask {
		dirPath: string;
		depth: number;
		ancestors: MutableNode[];
		dirDev: number;
		dirFs: string | undefined;
	}

	const pending: QueueTask[] = [
		{
			dirPath: rootPath,
			depth: 0,
			ancestors: [rootNode],
			dirDev: Number(rootStat.dev),
			dirFs: activeMount?.normalizedFs,
		},
	];

	const maybeEmitDelta = (force = false) => {
		if (!opts.onDelta) return;
		const now = Date.now();
		if (!force && now - lastDeltaAt < 180) return;
		lastDeltaAt = now;
		opts.onDelta({
			scannedFiles,
			scannedBytes:
				opts.basis === "apparent" ? rootNode.apparentBytes : rootNode.sizeBytes,
			eaccesCount,
			partialTree: collapseTree(rootNode, 0, maxDepth, topN),
		});
	};

	while (pending.length > 0) {
		if (opts.signal?.aborted) {
			throw new AppError("Cancelled", "Storage scan cancelled");
		}

		const batch = pending.splice(0, DEFAULT_CONCURRENCY);
		await Promise.all(
			batch.map(async ({ dirPath, depth, ancestors, dirDev, dirFs }) => {
				if (opts.signal?.aborted) return;

				let entries: Dirent[];
				try {
					entries = await readdirFn(dirPath, { withFileTypes: true });
				} catch (err) {
					const code = (err as NodeJS.ErrnoException).code;
					if (depth === 0 && (code === "ENOENT" || code === "ENOTDIR")) {
						throw new AppError(
							"NotFound",
							`Root path does not exist: ${rootPath}`,
						);
					}
					if (code === "EACCES" || code === "EPERM") {
						eaccesCount += 1;
					}
					return;
				}

				const parentNode = ancestors[ancestors.length - 1];
				if (!parentNode) return;

				for (const dirent of entries) {
					if (opts.signal?.aborted) return;
					const childPath = join(dirPath, dirent.name);

					if (excludedPoints.has(childPath)) {
						continue;
					}

					let st: Stats;
					try {
						st = await lstatFn(childPath);
					} catch (err) {
						const code = (err as NodeJS.ErrnoException).code;
						if (code === "EACCES" || code === "EPERM") {
							eaccesCount += 1;
						}
						continue;
					}

					const mountForChild = mountByPath.get(childPath);
					if (dirent.isDirectory() && !dirent.isSymbolicLink()) {
						if (isSnapshotSubvol(childPath, mountForChild)) {
							btrfsSnapshotsActive = true;
							continue;
						}
						const childDev = Number(st.dev);
						const childFs = mountForChild?.normalizedFs ?? dirFs;
						const isSubvol =
							Boolean(
								mountForChild?.normalizedFs === "btrfs" &&
									mountForChild.subvolume,
							) ||
							(dirFs === "btrfs" &&
								(!mountForChild || mountForChild.normalizedFs === "btrfs") &&
								childDev !== dirDev);

						if (isSubvol) {
							btrfsSubvolsSeen.add(childPath);
						}

						const childNode: MutableNode = {
							name: dirent.name,
							path: childPath,
							sizeBytes: 0,
							apparentBytes: 0,
							itemCount: 0,
							isDir: true,
							isSubvolume: isSubvol,
							children: [],
						};
						const nextAncestors =
							depth < maxDepth ? [...ancestors, childNode] : ancestors;
						if (depth < maxDepth) {
							parentNode.children.push(childNode);
						}
						pending.push({
							dirPath: childPath,
							depth: depth + 1,
							ancestors: nextAncestors,
							dirDev: childDev,
							dirFs: childFs,
						});
						continue;
					}

					// Regular file or symlink (never follow symlinks).
					scannedFiles += 1;
					const apparent = Number(st.size);
					const allocated = Number(st.blocks) * 512;

					let dedupedAllocated = allocated;
					let dedupedApparent = apparent;
					if (!dirent.isSymbolicLink() && Number(st.nlink) > 1) {
						const linkKey = `${st.dev}:${st.ino}`;
						if (seenHardlinks.has(linkKey)) {
							dedupedAllocated = 0;
							dedupedApparent = 0;
						} else {
							seenHardlinks.add(linkKey);
						}
					}

					for (const anc of ancestors) {
						anc.sizeBytes += dedupedAllocated;
						anc.apparentBytes += dedupedApparent;
						anc.itemCount += 1;
					}

					if (depth < maxDepth && !dirent.isSymbolicLink()) {
						parentNode.children.push({
							name: dirent.name,
							path: childPath,
							sizeBytes: dedupedAllocated,
							apparentBytes: dedupedApparent,
							itemCount: 1,
							isDir: false,
							isSubvolume: false,
							children: [],
						});
					}

					const checkSize =
						opts.basis === "apparent" ? dedupedApparent : dedupedAllocated;
					if (!dirent.isSymbolicLink() && checkSize >= largeMin) {
						const modeOwnerWritable = (Number(st.mode) & 0o200) !== 0;
						const myUid =
							typeof process.getuid === "function" ? process.getuid() : null;
						const ownedByUser = myUid === null || Number(st.uid) === myUid;
						insertLargeFile(largeFiles, {
							path: childPath,
							sizeBytes: dedupedAllocated,
							apparentBytes: dedupedApparent,
							modifiedAt: Math.round(st.mtimeMs),
							writable: modeOwnerWritable && ownedByUser,
						});
					}
				}
			}),
		);
		maybeEmitDelta(false);
	}

	if (opts.signal?.aborted) {
		throw new AppError("Cancelled", "Storage scan cancelled");
	}

	const tree = collapseTree(rootNode, 0, maxDepth, topN);
	maybeEmitDelta(true);

	return {
		rootPath,
		basis: opts.basis,
		totalBytes: rootNode.sizeBytes,
		apparentTotalBytes: rootNode.apparentBytes,
		eaccesCount,
		btrfsSnapshotsActive: btrfsSnapshotsActive || btrfsSubvolsSeen.size > 1,
		tree,
		largeFiles,
		scannedFiles,
		durationMs: Date.now() - startMs,
	};
}
