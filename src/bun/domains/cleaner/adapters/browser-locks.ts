/**
 * @file browser-locks.ts
 * @description Detects running Linux browsers and defines their safe cache directory paths.
 * @architecture Adapter within the cleaner domain slice consumed by `targets.ts` and `service.ts` to prevent cleaning active browser caches.
 * @agent_note Never include `~/.config` or `~/.mozilla` profile roots in `cacheDirs`; only dedicated cache paths are safe to clean.
 */

import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { BrowserCacheDefinition, CleanerEnvironment } from "../types";

/**
 * Builds cache, lockfile, and process-matching definitions for supported browsers.
 * @param env - Cleaner environment paths for home, XDG cache, and `/proc`.
 * @returns List of browser cache definitions for Firefox, Chromium, Chrome, and Brave.
 */
export function getBrowserDefinitions(
	env: CleanerEnvironment,
): BrowserCacheDefinition[] {
	return [
		{
			id: "firefox",
			name: "Firefox",
			processNames: ["firefox", "firefox-bin", "firefox-esr"],
			cgroupTokens: ["org.mozilla.firefox", "snap.firefox"],
			// Dedicated XDG/Flatpak/Snap cache roots ONLY — never ~/.config or ~/.mozilla profiles.
			cacheDirs: [
				join(env.xdgCacheHome, "mozilla", "firefox"),
				join(env.homeDir, ".var", "app", "org.mozilla.firefox", "cache"),
				join(env.homeDir, "snap", "firefox", "common", ".cache"),
			],
			singletonLocks: [],
			firefoxProfileRoots: [
				join(env.homeDir, ".mozilla", "firefox"),
				join(
					env.homeDir,
					".var",
					"app",
					"org.mozilla.firefox",
					".mozilla",
					"firefox",
				),
				join(env.homeDir, "snap", "firefox", "common", ".mozilla", "firefox"),
			],
		},
		{
			id: "chromium",
			name: "Chromium",
			processNames: ["chromium", "chromium-browser", "chrome"],
			cgroupTokens: ["org.chromium.Chromium", "snap.chromium"],
			cacheDirs: [
				join(env.xdgCacheHome, "chromium"),
				join(env.homeDir, ".var", "app", "org.chromium.Chromium", "cache"),
				join(env.homeDir, "snap", "chromium", "common", ".cache"),
			],
			singletonLocks: [
				join(env.homeDir, ".config", "chromium", "SingletonLock"),
				join(
					env.homeDir,
					".var",
					"app",
					"org.chromium.Chromium",
					"config",
					"chromium",
					"SingletonLock",
				),
				join(
					env.homeDir,
					"snap",
					"chromium",
					"current",
					".config",
					"chromium",
					"SingletonLock",
				),
			],
			firefoxProfileRoots: [],
		},
		{
			id: "chrome",
			name: "Google Chrome",
			processNames: ["chrome", "google-chrome"],
			cgroupTokens: ["com.google.Chrome"],
			cacheDirs: [
				join(env.xdgCacheHome, "google-chrome"),
				join(env.homeDir, ".var", "app", "com.google.Chrome", "cache"),
			],
			singletonLocks: [
				join(env.homeDir, ".config", "google-chrome", "SingletonLock"),
				join(
					env.homeDir,
					".var",
					"app",
					"com.google.Chrome",
					"config",
					"google-chrome",
					"SingletonLock",
				),
			],
			firefoxProfileRoots: [],
		},
		{
			id: "brave",
			name: "Brave",
			processNames: ["brave", "brave-browser"],
			cgroupTokens: ["com.brave.Browser", "snap.brave"],
			cacheDirs: [
				join(env.xdgCacheHome, "BraveSoftware"),
				join(env.homeDir, ".var", "app", "com.brave.Browser", "cache"),
				join(env.homeDir, "snap", "brave", "common", ".cache"),
			],
			singletonLocks: [
				join(
					env.homeDir,
					".config",
					"BraveSoftware",
					"Brave-Browser",
					"SingletonLock",
				),
				join(
					env.homeDir,
					".var",
					"app",
					"com.brave.Browser",
					"config",
					"BraveSoftware",
					"Brave-Browser",
					"SingletonLock",
				),
				join(
					env.homeDir,
					"snap",
					"brave",
					"current",
					".config",
					"BraveSoftware",
					"Brave-Browser",
					"SingletonLock",
				),
			],
			firefoxProfileRoots: [],
		},
	];
}

function listCurrentUserProcessSignals(procRoot: string): Array<{
	comm: string;
	cmdline: string;
	cgroup: string;
}> {
	const results: Array<{ comm: string; cmdline: string; cgroup: string }> = [];
	const myUid = typeof process.getuid === "function" ? process.getuid() : null;
	let pids: string[];
	try {
		pids = readdirSync(procRoot).filter((d) => /^\d+$/.test(d));
	} catch {
		return results;
	}

	for (const pid of pids) {
		const base = join(procRoot, pid);
		try {
			if (myUid !== null) {
				const st = lstatSync(base);
				if (Number(st.uid) !== myUid) continue;
			}
			const comm = existsSync(join(base, "comm"))
				? readFileSync(join(base, "comm"), "utf8").trim().toLowerCase()
				: "";
			const cmdline = existsSync(join(base, "cmdline"))
				? readFileSync(join(base, "cmdline"), "utf8")
						.replaceAll("\0", " ")
						.toLowerCase()
				: "";
			const cgroup = existsSync(join(base, "cgroup"))
				? readFileSync(join(base, "cgroup"), "utf8").toLowerCase()
				: "";
			results.push({ comm, cmdline, cgroup });
		} catch {
			// Ignore vanished processes.
		}
	}
	return results;
}

function hasAnyExistingLstat(paths: string[]): boolean {
	for (const p of paths) {
		try {
			lstatSync(p);
			return true;
		} catch {
			// Missing lock file.
		}
	}
	return false;
}

function hasFirefoxParentLock(profileRoots: string[]): boolean {
	for (const root of profileRoots) {
		if (!existsSync(root)) continue;
		let entries: string[];
		try {
			entries = readdirSync(root);
		} catch {
			continue;
		}
		for (const sub of entries) {
			const lockPath = join(root, sub, ".parentlock");
			const altLock = join(root, sub, "lock");
			if (hasAnyExistingLstat([lockPath, altLock])) {
				return true;
			}
		}
	}
	return false;
}

function isBrowserRunning(
	def: BrowserCacheDefinition,
	env: CleanerEnvironment,
	procCache?: Array<{ comm: string; cmdline: string; cgroup: string }>,
): boolean {
	if (hasAnyExistingLstat(def.singletonLocks)) return true;
	if (hasFirefoxParentLock(def.firefoxProfileRoots)) return true;

	const procs = procCache ?? listCurrentUserProcessSignals(env.procRoot);
	for (const p of procs) {
		if (
			def.processNames.some(
				(name) => p.comm === name || p.cmdline.includes(`/${name}`),
			)
		) {
			return true;
		}
		if (def.cgroupTokens.some((tok) => p.cgroup.includes(tok.toLowerCase()))) {
			return true;
		}
	}
	return false;
}

/**
 * Identifies which configured browsers are currently running via lockfiles, `/proc` names, or cgroups.
 * @param defs - Browser definitions to check.
 * @param env - Cleaner environment paths.
 * @returns Set of browser IDs currently detected as running.
 */
export function detectRunningBrowsers(
	defs: BrowserCacheDefinition[],
	env: CleanerEnvironment,
): Set<string> {
	const procCache = listCurrentUserProcessSignals(env.procRoot);
	const running = new Set<string>();
	for (const def of defs) {
		if (isBrowserRunning(def, env, procCache)) {
			running.add(def.id);
		}
	}
	return running;
}
