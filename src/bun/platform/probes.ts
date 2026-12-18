/**
 * @file probes.ts
 * @description Read-only Linux sysfs and CLI probes for power supply status, systemd journal disk usage, and orphan packages.
 * @architecture Platform-layer probe helpers in `src/bun/platform/` used by `updates`, `cleaner`, and `firmware-drivers` domains.
 * @agent_note Keep probes side-effect free and tolerant of missing sysfs paths or absent package managers.
 */

import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CommandRunner } from "./exec";

/** Aggregated battery and AC power state read from `/sys/class/power_supply`. */
export interface PowerSupplyStatus {
	hasBattery: boolean;
	acOnline: boolean;
	anyCharging: boolean;
	lowestDischargingPct: number | null;
	batteryLow: boolean;
}

const PKG_NAME_RE = /^[a-zA-Z0-9.+_:@-]+$/;
const CHARGING_STATUSES = new Set(["Charging", "Full", "Not charging"]);
const UNIT_MULTIPLIERS: Record<string, number> = {
	B: 1,
	K: 1024,
	KB: 1000,
	KIB: 1024,
	M: 1024 ** 2,
	MB: 1000 ** 2,
	MIB: 1024 ** 2,
	G: 1024 ** 3,
	GB: 1000 ** 3,
	GIB: 1024 ** 3,
	T: 1024 ** 4,
	TB: 1000 ** 4,
	TIB: 1024 ** 4,
	P: 1024 ** 5,
	PB: 1000 ** 5,
	PIB: 1024 ** 5,
};

function readTrimmedFile(path: string): string | null {
	try {
		return readFileSync(path, "utf8").trim();
	} catch {
		return null;
	}
}

function parseStrictCapacity(raw: string | null): number | null {
	if (!raw) return null;
	const value = Number(raw);
	return Number.isFinite(value) ? value : null;
}

/**
 * Inspects Linux `/sys/class/power_supply` entries to determine AC/charging state and battery level.
 * Defaults to AC online with no battery when sysfs is missing or unreadable (e.g., desktops).
 */
export function probePowerSupply(
	sysPowerPath = "/sys/class/power_supply",
): PowerSupplyStatus {
	const desktopFallback: PowerSupplyStatus = {
		hasBattery: false,
		acOnline: true,
		anyCharging: false,
		lowestDischargingPct: null,
		batteryLow: false,
	};

	if (!existsSync(sysPowerPath)) {
		return desktopFallback;
	}

	let entries: string[];
	try {
		entries = readdirSync(sysPowerPath).sort();
	} catch {
		return desktopFallback;
	}

	let hasBattery = false;
	let rawAcOnline = false;
	let anyCharging = false;
	const dischargingPcts: number[] = [];

	for (const name of entries) {
		const supplyDir = join(sysPowerPath, name);
		const stype = readTrimmedFile(join(supplyDir, "type"));
		if (!stype) continue;

		if (stype === "Mains" || stype.startsWith("USB")) {
			if (readTrimmedFile(join(supplyDir, "online")) === "1") {
				rawAcOnline = true;
			}
			continue;
		}

		if (stype !== "Battery") continue;
		hasBattery = true;

		const status = readTrimmedFile(join(supplyDir, "status")) ?? "";
		if (CHARGING_STATUSES.has(status)) {
			anyCharging = true;
		} else if (status === "Discharging") {
			const pct = parseStrictCapacity(
				readTrimmedFile(join(supplyDir, "capacity")),
			);
			if (pct !== null) {
				dischargingPcts.push(pct);
			}
		}
	}

	const lowestDischargingPct =
		dischargingPcts.length > 0 ? Math.min(...dischargingPcts) : null;
	const effectiveAcOnline =
		!hasBattery || rawAcOnline || (anyCharging && dischargingPcts.length === 0);
	const batteryLow =
		hasBattery &&
		!effectiveAcOnline &&
		lowestDischargingPct !== null &&
		lowestDischargingPct < 30;

	return {
		hasBattery,
		acOnline: effectiveAcOnline,
		anyCharging,
		lowestDischargingPct,
		batteryLow,
	};
}

/**
 * Parses the first human-readable byte size token (e.g. `1.5G`, `256 MiB`, `512 B`) into bytes.
 * Returns `0` when no valid size token is present.
 */
export function parseHumanByteSize(text: string): number {
	const match = text.match(/(\d+(?:\.\d+)?)\s*([KMGTP]i?B|[KMGTP]|B)\b/i);
	const rawNum = match?.[1];
	const rawUnit = match?.[2];
	if (!rawNum || !rawUnit) return 0;

	const value = Number(rawNum);
	if (!Number.isFinite(value)) return 0;

	const multiplier = UNIT_MULTIPLIERS[rawUnit.toUpperCase()];
	if (!multiplier) return 0;

	return Math.round(value * multiplier);
}

/**
 * Probes systemd journal disk usage via `journalctl --disk-usage` and returns bytes.
 * Returns `0` when `journalctl` is unavailable or exits non-zero.
 */
export async function probeJournalDiskUsage(
	runner: CommandRunner,
	hasJournalctl: boolean,
	opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<number> {
	if (!hasJournalctl) return 0;

	const res = await runner.run(["journalctl", "--disk-usage"], {
		timeoutMs: opts?.timeoutMs ?? 2500,
		signal: opts?.signal,
	});
	if (res.exitCode !== 0) return 0;

	return parseHumanByteSize(res.stdout);
}

function parsePacmanOrphans(stdout: string): string[] {
	const pkgs: string[] = [];
	for (const raw of stdout.split("\n")) {
		const name = raw.trim();
		if (name && PKG_NAME_RE.test(name)) {
			pkgs.push(name);
		}
	}
	return pkgs;
}

function parseAptOrphans(stdout: string): string[] {
	const pkgs: string[] = [];
	for (const raw of stdout.split("\n")) {
		if (!raw.startsWith("Remv ")) continue;
		const name = raw.split(/\s+/)[1];
		if (name && PKG_NAME_RE.test(name)) {
			pkgs.push(name);
		}
	}
	return pkgs;
}

function parseDnfOrphans(stdout: string): string[] {
	const pkgs: string[] = [];
	let inRemoving = false;

	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (/^(Removing|Removing unused dependencies)/.test(line)) {
			inRemoving = true;
			continue;
		}
		if (!inRemoving) continue;
		if (!line || line.startsWith("Transaction Summary")) {
			inRemoving = false;
			continue;
		}
		const parts = line.split(/\s+/);
		const candidate = parts[0];
		if (
			parts.length >= 2 &&
			candidate &&
			!candidate.startsWith("=") &&
			PKG_NAME_RE.test(candidate)
		) {
			pkgs.push(candidate);
		}
	}

	return pkgs;
}

/**
 * Probes removable orphan packages for `pacman`, `apt`, or `dnf` without mutating system state.
 * Returns sorted unique package names, or `[]` on immutable systems / unavailable managers.
 */
export async function probeOrphanPackages(
	runner: CommandRunner,
	pkgMgr: "dnf" | "apt" | "pacman" | undefined,
	opts?: { isImmutableOs?: boolean; signal?: AbortSignal },
): Promise<string[]> {
	if (opts?.isImmutableOs || !pkgMgr) {
		return [];
	}

	let pkgs: string[] = [];

	if (pkgMgr === "pacman") {
		const res = await runner.run(["pacman", "-Qdtq"], {
			timeoutMs: 3000,
			signal: opts?.signal,
		});
		if (res.exitCode !== 0) return [];
		pkgs = parsePacmanOrphans(res.stdout);
	} else if (pkgMgr === "apt") {
		const res = await runner.run(["apt-get", "-s", "autoremove"], {
			timeoutMs: 3000,
			signal: opts?.signal,
		});
		if (res.exitCode !== 0) return [];
		pkgs = parseAptOrphans(res.stdout);
	} else if (pkgMgr === "dnf") {
		const dnfBin = runner.hasBinary("dnf5") ? "dnf5" : "dnf";
		const res = await runner.run([dnfBin, "autoremove", "--assumeno"], {
			timeoutMs: 4000,
			signal: opts?.signal,
		});
		if (res.exitCode !== 0 && res.exitCode !== 1) return [];
		pkgs = parseDnfOrphans(res.stdout);
	}

	return [...new Set(pkgs)].sort();
}
