/**
 * @file targets.ts
 * @description Measures and cleans unprivileged cleanup targets and collects cleaner preview items.
 * @architecture Cleaner domain adapter that inspects filesystem trees, journal usage, and orphan packages to produce `CleanupPreviewItem` records.
 * @agent_note Hardlinked files (`nlink > 1`) are excluded from reclaimable byte totals; privileged targets are only measured here and mutated via the Python helper.
 */

import { createHash } from "node:crypto";
import {
	existsSync,
	lstatSync,
	readdirSync,
	rmdirSync,
	type Stats,
	unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import {
	probeJournalDiskUsage,
	probeOrphanPackages,
} from "#bun/platform/probes.ts";
import { AppError } from "#shared/errors.ts";
import type { CleanupPreviewItem } from "#shared/schemas/cleaner.ts";
import type { CleanerEnvironment, CleanerPreviewDeps } from "../types";
import { detectRunningBrowsers, getBrowserDefinitions } from "./browser-locks";

const NINETY_DAYS_MS = 90 * 24 * 60 * 60 * 1000;

/**
 * Creates the default `CleanerEnvironment` from process environment variables and standard Linux paths.
 * @returns Default cleaner environment configuration.
 */
export function createDefaultCleanerEnv(): CleanerEnvironment {
	const homeDir = process.env.HOME?.trim() || homedir();
	const xdgCacheHome =
		process.env.XDG_CACHE_HOME?.trim() || join(homeDir, ".cache");
	const xdgDataHome =
		process.env.XDG_DATA_HOME?.trim() || join(homeDir, ".local", "share");
	return {
		homeDir,
		xdgCacheHome,
		xdgDataHome,
		procRoot: "/proc",
		coredumpDir: "/var/lib/systemd/coredump",
		varCacheRoot: "/var/cache",
		nowMs: () => Date.now(),
	};
}

function throwIfAborted(
	signal: AbortSignal | undefined,
	message: string,
): void {
	if (signal?.aborted) {
		throw new AppError("Cancelled", message);
	}
}

function measureStatAllocatedBytes(
	st: Pick<Stats, "blocks" | "size" | "nlink" | "isSymbolicLink">,
	includeHardlinked = false,
): number {
	if (!includeHardlinked && !st.isSymbolicLink() && Number(st.nlink) > 1) {
		return 0;
	}
	return Number(st.blocks) * 512 || Number(st.size);
}

/**
 * Recursively measures allocated bytes and item count for a directory tree, excluding hardlinked files.
 * @param dirPath - Root directory path to measure.
 * @param signal - Optional abort signal to cancel traversal.
 * @returns Allocated reclaimable bytes, excluded hardlinked bytes, and total item count.
 */
export function measureDirTree(
	dirPath: string,
	signal?: AbortSignal,
): {
	bytes: number;
	hardlinkExcludedBytes: number;
	itemCount: number;
} {
	throwIfAborted(signal, "Cleanup preview cancelled");
	if (!existsSync(dirPath)) {
		return { bytes: 0, hardlinkExcludedBytes: 0, itemCount: 0 };
	}
	let bytes = 0;
	let hardlinkExcludedBytes = 0;
	let itemCount = 0;
	const stack = [dirPath];

	while (stack.length > 0) {
		throwIfAborted(signal, "Cleanup preview cancelled");
		const cur = stack.pop();
		if (!cur) break;
		let entries: string[];
		try {
			entries = readdirSync(cur);
		} catch {
			continue;
		}
		for (const name of entries) {
			throwIfAborted(signal, "Cleanup preview cancelled");
			const full = join(cur, name);
			try {
				const st = lstatSync(full);
				if (st.isDirectory() && !st.isSymbolicLink()) {
					stack.push(full);
				} else {
					itemCount += 1;
					if (!st.isSymbolicLink() && Number(st.nlink) > 1) {
						// Hardlinked into active projects (e.g. ~/.bun/install/cache); freeing cache entry won't free blocks.
						hardlinkExcludedBytes += measureStatAllocatedBytes(st, true);
					} else {
						bytes += measureStatAllocatedBytes(st);
					}
				}
			} catch {
				// Ignore transient ENOENT.
			}
		}
	}
	return { bytes, hardlinkExcludedBytes, itemCount };
}

function sha256Lines(items: string[]): string {
	return createHash("sha256")
		.update([...items].sort().join("\n"))
		.digest("hex");
}

/**
 * Scans all cleaner targets and builds preview items with reclaimable byte estimates.
 * @param deps - Cleaner preview dependencies including environment, runner, capabilities, and trash state.
 * @returns Array of cleanup preview items across safe and high-friction tiers.
 */
export async function collectCleanerPreview(
	deps: CleanerPreviewDeps,
): Promise<CleanupPreviewItem[]> {
	const { env, runner, capabilities, signal, onProgress } = deps;
	const now = env.nowMs ? env.nowMs() : Date.now();
	const items: CleanupPreviewItem[] = [];

	// 1. Safe: Thumbnails
	const thumbDir = join(env.xdgCacheHome, "thumbnails");
	onProgress?.(`Scanning ${thumbDir}`);
	const thumbStats = measureDirTree(thumbDir, signal);
	items.push({
		id: "thumbnails",
		title: "Thumbnail Cache",
		description: "Desktop image/video thumbnails regenerated on demand.",
		tier: "safe",
		defaultChecked: true,
		estimatedBytes: thumbStats.bytes,
		itemCount: thumbStats.itemCount,
		requiresPrivilege: false,
		candidatePaths: existsSync(thumbDir) ? [thumbDir] : [],
		inspector: {
			paths: [thumbDir],
			accountingBasis: "allocated",
			timestamp: now,
		},
	});

	// 2. Safe: Closed Browser Caches (strictly outside ~/.config)
	const browserDefs = getBrowserDefinitions(env);
	const runningBrowsers = detectRunningBrowsers(browserDefs, env);
	let browserBytes = 0;
	let browserCount = 0;
	const cleanableBrowserDirs: string[] = [];
	const skippedBrowsers: string[] = [];

	for (const def of browserDefs) {
		const existingDirs = def.cacheDirs.filter((d) => existsSync(d));
		if (existingDirs.length === 0) continue;
		if (runningBrowsers.has(def.id)) {
			skippedBrowsers.push(def.name);
			continue;
		}
		for (const d of existingDirs) {
			onProgress?.(`Scanning ${d}`);
			const s = measureDirTree(d, signal);
			browserBytes += s.bytes;
			browserCount += s.itemCount;
			cleanableBrowserDirs.push(d);
		}
	}

	items.push({
		id: "browser_caches",
		title: "Web Browser Caches",
		description:
			"Temporary browser cache files only (never touches ~/.config, logins, cookies, or history).",
		tier: "safe",
		defaultChecked:
			skippedBrowsers.length === 0 || cleanableBrowserDirs.length > 0,
		estimatedBytes: browserBytes,
		itemCount: browserCount,
		requiresPrivilege: false,
		warningBadge:
			skippedBrowsers.length > 0
				? `Skipped (open): ${skippedBrowsers.join(", ")}`
				: undefined,
		candidatePaths: cleanableBrowserDirs,
		inspector: {
			paths: cleanableBrowserDirs,
			accountingBasis: "allocated",
			timestamp: now,
			notes:
				skippedBrowsers.length > 0
					? `Skipped open browsers: ${skippedBrowsers.join(", ")}`
					: undefined,
		},
	});

	// 3. Safe: Flatpak Unused Runtimes
	const expectedRuntimes: string[] = [];
	if (capabilities.packageManagers.includes("flatpak")) {
		onProgress?.("Checking unused Flatpak runtimes");
		const fpRes = await runner.run(
			["flatpak", "uninstall", "--system", "--unused", "--assumeno"],
			{ timeoutMs: 4000, signal },
		);
		for (const raw of fpRes.stdout.split("\n")) {
			const m = raw.match(/\b((?:runtime|app)\/[a-zA-Z0-9.+_:@/-]+)\b/);
			if (m?.[1]) expectedRuntimes.push(m[1]);
		}
	}
	const uniqueRuntimes = [...new Set(expectedRuntimes)].sort();
	items.push({
		id: "flatpak_unused",
		title: "Unused Flatpak Runtimes",
		description:
			"Old Flatpak shared components no longer needed by installed apps.",
		tier: "safe",
		defaultChecked: true,
		estimatedBytes: 0,
		itemCount: uniqueRuntimes.length,
		requiresPrivilege: true,
		expectedRuntimes: uniqueRuntimes,
		inspector: {
			paths: uniqueRuntimes,
			argv:
				uniqueRuntimes.length > 0
					? ["flatpak", "uninstall", "--system", "-y", ...uniqueRuntimes]
					: ["flatpak", "uninstall", "--system", "--unused", "--assumeno"],
			accountingBasis: "repo-reported",
			timestamp: now,
		},
	});

	// 4. Safe: Native Package Caches
	const pkgMgr = capabilities.packageManagers.find(
		(m) => m === "dnf" || m === "apt" || m === "pacman" || m === "zypper",
	);
	const varCacheRoot = env.varCacheRoot ?? "/var/cache";
	let pkgCacheBytes = 0;
	if (pkgMgr) {
		onProgress?.(`Scanning ${pkgMgr} package cache`);
	}
	if (pkgMgr === "apt")
		pkgCacheBytes = measureDirTree(
			join(varCacheRoot, "apt", "archives"),
			signal,
		).bytes;
	else if (pkgMgr === "dnf")
		pkgCacheBytes =
			measureDirTree(join(varCacheRoot, "libdnf5"), signal).bytes +
			measureDirTree(join(varCacheRoot, "dnf"), signal).bytes;
	else if (pkgMgr === "pacman")
		pkgCacheBytes = measureDirTree(
			join(varCacheRoot, "pacman", "pkg"),
			signal,
		).bytes;

	items.push({
		id: "pkg_cache_old",
		title: "Old Package Installer Cache",
		description: pkgMgr
			? `Old downloaded ${pkgMgr} installer files (pacman keeps the latest 2 versions via paccache).`
			: "No supported native package cache found.",
		tier: "safe",
		defaultChecked: Boolean(pkgMgr) && !capabilities.isImmutableOs,
		estimatedBytes: pkgCacheBytes,
		itemCount: pkgCacheBytes > 0 ? 1 : 0,
		requiresPrivilege: true,
		warningBadge: capabilities.isImmutableOs
			? "Disabled on Read-Only OS"
			: undefined,
		inspector: {
			argv: pkgMgr ? [pkgMgr, "clean-cache (old)"] : [],
			accountingBasis: "allocated",
			timestamp: now,
		},
	});

	// 5. Safe: Systemd Journal Vacuum
	if (capabilities.hasJournalctl) {
		onProgress?.("Checking systemd journal disk usage");
	}
	const journalBytes = await probeJournalDiskUsage(
		runner,
		capabilities.hasJournalctl,
		{ timeoutMs: 2500, signal },
	);
	items.push({
		id: "journal_vacuum",
		title: "Old System Logs (Keep 7 Days)",
		description: "Remove archived systemd journal logs older than 7 days.",
		tier: "safe",
		defaultChecked: capabilities.hasJournalctl,
		estimatedBytes: journalBytes,
		itemCount: journalBytes > 0 ? 1 : 0,
		requiresPrivilege: true,
		inspector: {
			argv: ["journalctl", "--vacuum-time=7d"],
			accountingBasis: "allocated",
			timestamp: now,
		},
	});

	// 6. Review: Package Orphans
	const orphanMgr =
		pkgMgr === "dnf" || pkgMgr === "apt" || pkgMgr === "pacman"
			? pkgMgr
			: undefined;
	const sortedOrphans = await probeOrphanPackages(runner, orphanMgr, {
		isImmutableOs: capabilities.isImmutableOs,
		signal,
	});
	items.push({
		id: "pkg_orphans",
		title: "Unused System Packages",
		description:
			"Dependency packages no longer needed by any installed app (matched to this scan).",
		tier: "review",
		defaultChecked: false,
		estimatedBytes: 0,
		itemCount: sortedOrphans.length,
		requiresPrivilege: true,
		expectedPackages: sortedOrphans,
		inspector: {
			paths: sortedOrphans,
			argv:
				pkgMgr === "pacman"
					? ["pacman", "-R", "--noconfirm", ...sortedOrphans]
					: pkgMgr
						? [pkgMgr, "autoremove", "-y"]
						: [],
			accountingBasis: "repo-reported",
			timestamp: now,
		},
	});

	// 7. Review: Dev Toolchain Caches (with hardlink exclusion!)
	const devRoots = [
		join(env.xdgCacheHome, "pip"),
		join(env.xdgCacheHome, "uv"),
		join(env.homeDir, ".npm"),
		join(env.homeDir, ".bun", "install", "cache"),
		join(env.homeDir, ".cargo", "registry", "cache"),
		join(env.xdgCacheHome, "go-build"),
	];
	let devBytes = 0;
	let devHardlinks = 0;
	let devCount = 0;
	const activeDevRoots: string[] = [];
	for (const r of devRoots) {
		if (!existsSync(r)) continue;
		const st = measureDirTree(r, signal);
		devBytes += st.bytes;
		devHardlinks += st.hardlinkExcludedBytes;
		devCount += st.itemCount;
		activeDevRoots.push(r);
	}
	items.push({
		id: "dev_caches",
		title: "Developer Build Caches",
		description:
			"Package and build caches for pip, uv, npm, bun, cargo, and Go.",
		tier: "review",
		defaultChecked: false,
		estimatedBytes: devBytes,
		hardlinkExcludedBytes: devHardlinks,
		itemCount: devCount,
		requiresPrivilege: false,
		warningBadge:
			devHardlinks > 0
				? "Will re-download on next build (shared hardlinked files excluded)"
				: "Will re-download on next build",
		candidatePaths: activeDevRoots,
		inspector: {
			paths: activeDevRoots,
			accountingBasis: "allocated",
			timestamp: now,
			notes:
				devHardlinks > 0
					? `${devHardlinks} bytes in hardlinked files (st_nlink > 1) stay referenced on disk.`
					: undefined,
		},
	});

	// 8. Review: Systemd Coredumps
	const coredumpNames: string[] = [];
	let coredumpBytes = 0;
	if (existsSync(env.coredumpDir)) {
		try {
			for (const name of readdirSync(env.coredumpDir).sort()) {
				throwIfAborted(signal, "Cleanup preview cancelled");
				const full = join(env.coredumpDir, name);
				try {
					const st = lstatSync(full);
					if (st.isFile()) {
						coredumpNames.push(name);
						coredumpBytes += measureStatAllocatedBytes(st);
					}
				} catch {
					// Skip unreadable.
				}
			}
		} catch {
			// Permission denied unprivileged.
		}
	}
	items.push({
		id: "coredumps",
		title: "System Crash Reports",
		description: "Saved crash dump files under /var/lib/systemd/coredump.",
		tier: "review",
		defaultChecked: false,
		estimatedBytes: coredumpBytes,
		itemCount: coredumpNames.length,
		requiresPrivilege: true,
		expectedCount: coredumpNames.length,
		previewDigest: sha256Lines(coredumpNames),
		inspector: {
			paths: coredumpNames.map((n) => join(env.coredumpDir, n)),
			accountingBasis: "allocated",
			timestamp: now,
		},
	});

	// 9. Review: Old ~/Downloads untouched >90d using max(mtime, ctime)
	const downloadsDir = join(env.homeDir, "Downloads");
	const oldDownloads: string[] = [];
	let oldDownloadBytes = 0;
	if (existsSync(downloadsDir)) {
		try {
			for (const name of readdirSync(downloadsDir).sort()) {
				throwIfAborted(signal, "Cleanup preview cancelled");
				const full = join(downloadsDir, name);
				try {
					const st = lstatSync(full);
					const touchedAt = Math.max(st.mtimeMs, st.ctimeMs);
					if (now - touchedAt > NINETY_DAYS_MS) {
						oldDownloads.push(full);
						oldDownloadBytes +=
							st.isDirectory() && !st.isSymbolicLink()
								? measureDirTree(full, signal).bytes
								: measureStatAllocatedBytes(st);
					}
				} catch {
					// Ignore unreadable item.
				}
			}
		} catch {
			// Downloads unreadable.
		}
	}
	items.push({
		id: "downloads_old",
		title: "Old Downloads (Over 90 Days)",
		description:
			"Files in ~/Downloads untouched for 90+ days (safely moved to Prune Trash).",
		tier: "review",
		defaultChecked: false,
		estimatedBytes: oldDownloadBytes,
		itemCount: oldDownloads.length,
		requiresPrivilege: false,
		candidatePaths: oldDownloads,
		inspector: {
			paths: oldDownloads,
			accountingBasis: "allocated",
			timestamp: now,
		},
	});

	// 10. High-Friction: Desktop XDG Trash
	const xdgTrashFiles = join(env.xdgDataHome, "Trash", "files");
	const xdgTrashInfo = join(env.xdgDataHome, "Trash", "info");
	const xdgTrashStats = measureDirTree(xdgTrashFiles, signal);
	items.push({
		id: "xdg_trash",
		title: "Desktop Trash (~/.local/share/Trash)",
		description:
			"Permanently empty your desktop Trash bin (separate from Prune Trash).",
		tier: "high-friction",
		defaultChecked: false,
		estimatedBytes: xdgTrashStats.bytes,
		itemCount: xdgTrashStats.itemCount,
		requiresPrivilege: false,
		warningBadge: "Permanent (Desktop Trash)",
		candidatePaths: [xdgTrashFiles, xdgTrashInfo].filter((p) => existsSync(p)),
		inspector: {
			paths: [xdgTrashFiles],
			accountingBasis: "allocated",
			timestamp: now,
		},
	});

	// 11. High-Friction: Prune Staging Trash
	items.push({
		id: "prune_staging_trash",
		title: "Prune Trash",
		description: "Permanently delete items currently held in Prune Trash.",
		tier: "high-friction",
		defaultChecked: false,
		estimatedBytes: deps.activeTrashBytes,
		itemCount: deps.activeTrashCount,
		requiresPrivilege: false,
		warningBadge: "Permanent (Needs Confirmation)",
		candidateTrashIds: [...deps.activeTrashIds],
		inspector: {
			paths: [join(env.xdgDataHome, "prune", "trash")],
			accountingBasis: "allocated",
			timestamp: now,
		},
	});

	return items;
}

export interface CleanDirectoryOptions {
	signal?: AbortSignal;
	onRemoveEntry?: (entryPath: string) => void;
	onEntryFreed?: (freedBytes: number) => void;
}

export interface CleanDirectoryResult {
	removedCount: number;
	freedBytes: number;
}

function isEnoentError(error: unknown): boolean {
	return (
		typeof error === "object" &&
		error !== null &&
		"code" in error &&
		(error as NodeJS.ErrnoException).code === "ENOENT"
	);
}

/**
 * Removes contents of a directory without privilege escalation, optionally pruning only old files or staging to trash.
 * @param dirPath - Target directory whose contents should be cleaned.
 * @param options - Cleaning options including age threshold, trash staging, and abort signal.
 * @returns Summary of freed bytes and removed or staged item counts.
 */
export function cleanDirectoryContentsUnprivileged(
	dirPath: string,
	opts?: CleanDirectoryOptions,
): CleanDirectoryResult {
	const signal = opts?.signal;
	throwIfAborted(signal, "Cleanup cancelled");

	let rootStat: Stats;
	try {
		rootStat = lstatSync(dirPath);
	} catch (err) {
		if (isEnoentError(err)) {
			return { removedCount: 0, freedBytes: 0 };
		}
		throw err;
	}
	if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
		return { removedCount: 0, freedBytes: 0 };
	}

	let removedCount = 0;
	let freedBytes = 0;
	let lastNotifyMs = 0;

	const notifyRemove = (entryPath: string) => {
		if (!opts?.onRemoveEntry) return;
		const now = Date.now();
		if (removedCount === 0 || now - lastNotifyMs >= 60) {
			lastNotifyMs = now;
			opts.onRemoveEntry(entryPath);
		}
	};

	const stack: Array<{ path: string; isRoot: boolean; expanded: boolean }> = [
		{ path: dirPath, isRoot: true, expanded: false },
	];

	while (stack.length > 0) {
		throwIfAborted(signal, "Cleanup cancelled");
		const frame = stack[stack.length - 1];
		if (!frame) break;

		if (frame.expanded) {
			stack.pop();
			if (!frame.isRoot) {
				throwIfAborted(signal, "Cleanup cancelled");
				notifyRemove(frame.path);
				try {
					rmdirSync(frame.path);
					removedCount += 1;
				} catch (err) {
					if (!isEnoentError(err)) throw err;
				}
			}
			continue;
		}

		frame.expanded = true;
		let entries: string[];
		try {
			entries = readdirSync(frame.path).sort();
		} catch (err) {
			if (isEnoentError(err)) {
				stack.pop();
				continue;
			}
			throw err;
		}

		const subdirs: string[] = [];
		for (const name of entries) {
			throwIfAborted(signal, "Cleanup cancelled");
			const fullPath = join(frame.path, name);
			let st: Stats;
			try {
				st = lstatSync(fullPath);
			} catch (err) {
				if (isEnoentError(err)) continue;
				throw err;
			}
			if (st.isDirectory() && !st.isSymbolicLink()) {
				subdirs.push(fullPath);
			} else {
				const freed = measureStatAllocatedBytes(st);
				throwIfAborted(signal, "Cleanup cancelled");
				notifyRemove(fullPath);
				throwIfAborted(signal, "Cleanup cancelled");
				try {
					unlinkSync(fullPath);
				} catch (err) {
					if (isEnoentError(err)) continue;
					throw err;
				}
				removedCount += 1;
				freedBytes += freed;
				opts?.onEntryFreed?.(freed);
			}
		}

		for (let i = subdirs.length - 1; i >= 0; i -= 1) {
			const sub = subdirs[i];
			if (sub) {
				stack.push({ path: sub, isRoot: false, expanded: false });
			}
		}
	}

	return { removedCount, freedBytes };
}
