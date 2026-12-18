/**
 * @file probes.ts
 * @description Linux `/proc`, `/sys/class/hwmon`, and `systemd` parsers and async hardware probes.
 * @architecture Telemetry domain adapter consumed by `TelemetryService` using an injectable `TelemetryFs` abstraction.
 * @agent_note All file reads must go through `TelemetryFs` with `AbortSignal` propagation so cancelled ticks abort cleanly.
 */

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { type CommandRunner, throwIfAborted } from "#bun/platform/exec.ts";
import { probeJournalDiskUsage } from "#bun/platform/probes.ts";
import { AppError } from "#shared/errors.ts";
import type { FanMetric, ProcessMetric } from "#shared/schemas/telemetry.ts";
import type {
	CpuTicksSample,
	SystemdHealthSummary,
	TelemetryFs,
} from "./types";

const VIRTUAL_NET_PREFIXES = [
	"lo",
	"veth",
	"docker",
	"virbr",
	"br-",
	"tun",
	"tap",
];
const PHYSICAL_DISK_RE = /^(sd[a-z]+|vd[a-z]+|hd[a-z]+|nvme\d+n\d+|mmcblk\d+)$/;

/**
 * Creates the default Node/Bun filesystem adapter for telemetry probes.
 * @returns A `TelemetryFs` implementation backed by `node:fs/promises`.
 */
export function createNodeTelemetryFs(): TelemetryFs {
	return {
		async readText(path: string, signal?: AbortSignal): Promise<string | null> {
			throwIfAborted(signal);
			try {
				const text = await readFile(path, { encoding: "utf8", signal });
				throwIfAborted(signal);
				return text;
			} catch (error) {
				throwIfAborted(signal);
				if (error instanceof AppError && error.code === "Cancelled") {
					throw error;
				}
				return null;
			}
		},
		async listDir(path: string, signal?: AbortSignal): Promise<string[]> {
			throwIfAborted(signal);
			try {
				const entries = await readdir(path);
				throwIfAborted(signal);
				return entries;
			} catch (error) {
				throwIfAborted(signal);
				if (error instanceof AppError && error.code === "Cancelled") {
					throw error;
				}
				return [];
			}
		},
	};
}

export function parseProcStat(raw: string): CpuTicksSample {
	let total = 0;
	let idle = 0;
	const perCore: Array<{ total: number; idle: number }> = [];

	for (const rawLine of raw.split("\n")) {
		const line = rawLine.trim();
		if (!line.startsWith("cpu")) continue;
		const parts = line.split(/\s+/);
		const tag = parts[0] ?? "";
		const nums = parts.slice(1).map((n) => Number(n) || 0);
		if (nums.length < 4) continue;
		const sum = nums.reduce((a, b) => a + b, 0);
		const idleTicks = (nums[3] ?? 0) + (nums[4] ?? 0);
		if (tag === "cpu") {
			total = sum;
			idle = idleTicks;
		} else if (/^cpu\d+$/.test(tag)) {
			perCore.push({ total: sum, idle: idleTicks });
		}
	}

	return { total, idle, perCore };
}

export function computeCpuDelta(
	prev: CpuTicksSample | null,
	curr: CpuTicksSample,
): { cpuPct: number; perCorePct: number[] } {
	if (!prev) {
		return { cpuPct: 0, perCorePct: curr.perCore.map(() => 0) };
	}
	const dTotal = Math.max(1, curr.total - prev.total);
	const dIdle = Math.max(0, curr.idle - prev.idle);
	const cpuPct = Number(
		Math.max(0, Math.min(100, ((dTotal - dIdle) / dTotal) * 100)).toFixed(1),
	);

	const perCorePct = curr.perCore.map((core, idx) => {
		const prevCore = prev.perCore[idx];
		if (!prevCore) return 0;
		const cTot = Math.max(1, core.total - prevCore.total);
		const cIdle = Math.max(0, core.idle - prevCore.idle);
		return Number(
			Math.max(0, Math.min(100, ((cTot - cIdle) / cTot) * 100)).toFixed(1),
		);
	});
	return { cpuPct, perCorePct };
}

export function parseLoadAvg(raw: string): [number, number, number] {
	const parts = raw.trim().split(/\s+/);
	return [Number(parts[0]) || 0, Number(parts[1]) || 0, Number(parts[2]) || 0];
}

export function parseMemInfo(raw: string): {
	memUsedBytes: number;
	memAvailBytes: number;
	memTotalBytes: number;
	swapUsedBytes: number;
	swapTotalBytes: number;
} {
	const kbMap = new Map<string, number>();
	for (const line of raw.split("\n")) {
		const m = line.match(/^([^:]+):\s+(\d+)\s*kB/i);
		if (m?.[1] && m[2]) {
			kbMap.set(m[1], Number(m[2]) * 1024);
		}
	}
	const memTotalBytes = kbMap.get("MemTotal") ?? 0;
	const memAvailBytes = kbMap.get("MemAvailable") ?? kbMap.get("MemFree") ?? 0;
	const memUsedBytes = Math.max(0, memTotalBytes - memAvailBytes);
	const swapTotalBytes = kbMap.get("SwapTotal") ?? 0;
	const swapFreeBytes = kbMap.get("SwapFree") ?? swapTotalBytes;
	const swapUsedBytes = Math.max(0, swapTotalBytes - swapFreeBytes);
	return {
		memUsedBytes,
		memAvailBytes,
		memTotalBytes,
		swapUsedBytes,
		swapTotalBytes,
	};
}

export function parsePsiSome(raw: string | null): number | null {
	if (!raw) return null;
	for (const line of raw.split("\n")) {
		if (line.startsWith("some ")) {
			const m = line.match(/avg10=([\d.]+)/);
			if (m?.[1]) return Number(m[1]);
		}
	}
	return null;
}

export function parseDiskStats(raw: string): {
	readBytes: number;
	writeBytes: number;
} {
	let readSectors = 0;
	let writeSectors = 0;
	for (const rawLine of raw.split("\n")) {
		const parts = rawLine.trim().split(/\s+/);
		if (parts.length < 10) continue;
		const dev = parts[2] ?? "";
		if (!PHYSICAL_DISK_RE.test(dev)) continue;
		readSectors += Number(parts[5]) || 0;
		writeSectors += Number(parts[9]) || 0;
	}
	return {
		readBytes: readSectors * 512,
		writeBytes: writeSectors * 512,
	};
}

export function parseNetDev(raw: string): {
	rxBytes: number;
	txBytes: number;
} {
	let rxBytes = 0;
	let txBytes = 0;
	for (const rawLine of raw.split("\n")) {
		const colon = rawLine.indexOf(":");
		if (colon === -1) continue;
		const iface = rawLine.slice(0, colon).trim();
		if (VIRTUAL_NET_PREFIXES.some((p) => iface === p || iface.startsWith(p))) {
			continue;
		}
		const nums = rawLine
			.slice(colon + 1)
			.trim()
			.split(/\s+/);
		rxBytes += Number(nums[0]) || 0;
		txBytes += Number(nums[8]) || 0;
	}
	return { rxBytes, txBytes };
}

export async function readHwmonThermals(
	fs: TelemetryFs,
	signal?: AbortSignal,
): Promise<{
	tempMaxMc: number;
	tempLimitMc: number | null;
}> {
	throwIfAborted(signal);
	const hwmons = await fs.listDir("/sys/class/hwmon", signal);
	throwIfAborted(signal);
	let maxMc = 0;
	let matchedCritMc: number | null = null;

	for (const hw of hwmons) {
		throwIfAborted(signal);
		const dir = join("/sys/class/hwmon", hw);
		const files = await fs.listDir(dir, signal);
		throwIfAborted(signal);
		const inputs = files.filter((f) => /^temp\d+_input$/.test(f));

		for (const inputFile of inputs) {
			throwIfAborted(signal);
			const prefix = inputFile.replace("_input", "");
			const rawVal = await fs.readText(join(dir, inputFile), signal);
			throwIfAborted(signal);
			if (!rawVal) continue;
			const mc = Number(rawVal.trim());
			if (!Number.isFinite(mc)) continue;

			const critRaw = await fs.readText(join(dir, `${prefix}_crit`), signal);
			const maxRaw = await fs.readText(join(dir, `${prefix}_max`), signal);
			throwIfAborted(signal);
			const critMc = critRaw ? Number(critRaw.trim()) : null;
			const limitMc =
				critMc && Number.isFinite(critMc) && critMc > 0
					? critMc
					: maxRaw && Number.isFinite(Number(maxRaw.trim()))
						? Number(maxRaw.trim())
						: null;

			// Discard bogus disconnected readings (<= 0 C or >= 125 C without matching sensor limit)
			if (mc <= 0) continue;
			if (mc >= 125_000 && (!limitMc || mc < limitMc)) continue;

			if (mc > maxMc) {
				maxMc = mc;
				matchedCritMc = limitMc;
			}
		}
	}

	return { tempMaxMc: maxMc, tempLimitMc: matchedCritMc };
}

export async function readHwmonFans(
	fs: TelemetryFs,
	signal?: AbortSignal,
): Promise<{
	fans: FanMetric[];
	fanMaxRpm: number | null;
}> {
	throwIfAborted(signal);
	const hwmons = await fs.listDir("/sys/class/hwmon", signal);
	throwIfAborted(signal);
	const fans: FanMetric[] = [];
	let maxRpm = -1;

	for (const hw of hwmons) {
		throwIfAborted(signal);
		const dir = join("/sys/class/hwmon", hw);
		const files = await fs.listDir(dir, signal);
		throwIfAborted(signal);
		const inputs = files.filter((f) => /^fan\d+_input$/.test(f));
		const nameRaw =
			inputs.length > 0 ? await fs.readText(join(dir, "name"), signal) : null;
		throwIfAborted(signal);
		const chipName = nameRaw?.trim() || hw;

		for (const inputFile of inputs) {
			throwIfAborted(signal);
			const prefix = inputFile.replace("_input", "");
			const rawVal = await fs.readText(join(dir, inputFile), signal);
			throwIfAborted(signal);
			if (!rawVal) continue;
			const rpm = Number(rawVal.trim());
			if (!Number.isFinite(rpm) || rpm < 0 || rpm > 50_000) continue;

			const labelRaw = await fs.readText(join(dir, `${prefix}_label`), signal);
			throwIfAborted(signal);
			const label = labelRaw?.trim() || `${chipName} ${prefix}`;
			fans.push({ label, rpm: Math.round(rpm) });
			if (rpm > maxRpm) maxRpm = Math.round(rpm);
		}
	}

	return {
		fans: fans.slice(0, 8),
		fanMaxRpm: maxRpm >= 0 ? maxRpm : null,
	};
}

export interface ProcessJiffiesState {
	prevTotalCpuJiffies: number;
	prevProcJiffies: Map<string, number>;
}

export async function readTopProcesses(
	fs: TelemetryFs,
	memTotalBytes: number,
	limit = 15,
	totalCpuJiffies = 0,
	jiffiesState?: ProcessJiffiesState,
	signal?: AbortSignal,
): Promise<ProcessMetric[]> {
	throwIfAborted(signal);
	const entries = await fs.listDir("/proc", signal);
	throwIfAborted(signal);
	const procs: Array<ProcessMetric & { jiffies: number; key: string }> = [];
	const pageSize = 4096;
	const nextProcMap = new Map<string, number>();

	const cpuDelta =
		jiffiesState &&
		jiffiesState.prevTotalCpuJiffies > 0 &&
		totalCpuJiffies > jiffiesState.prevTotalCpuJiffies
			? totalCpuJiffies - jiffiesState.prevTotalCpuJiffies
			: 0;

	for (const entry of entries) {
		throwIfAborted(signal);
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		const [statRaw, statmRaw, commRaw] = await Promise.all([
			fs.readText(`/proc/${entry}/stat`, signal),
			fs.readText(`/proc/${entry}/statm`, signal),
			fs.readText(`/proc/${entry}/comm`, signal),
		]);
		throwIfAborted(signal);
		if (!statRaw || !statmRaw) continue;
		const rparen = statRaw.lastIndexOf(")");
		if (rparen === -1) continue;
		const rest = statRaw.slice(rparen + 2).split(/\s+/);
		const utime = Number(rest[11]) || 0;
		const stime = Number(rest[12]) || 0;
		const starttime = rest[19] ?? "0";
		const procJiffies = utime + stime;
		const key = `${pid}:${starttime}`;
		nextProcMap.set(key, procJiffies);

		let cpuPct = 0;
		if (cpuDelta > 0 && jiffiesState) {
			const prev = jiffiesState.prevProcJiffies.get(key);
			if (prev !== undefined && procJiffies >= prev) {
				cpuPct = Number(
					Math.min(100, ((procJiffies - prev) / cpuDelta) * 100).toFixed(1),
				);
			}
		}

		const rssPages = Number(statmRaw.trim().split(/\s+/)[1]) || 0;
		const rssBytes = rssPages * pageSize;
		const memPct =
			memTotalBytes > 0
				? Number(((rssBytes / memTotalBytes) * 100).toFixed(1))
				: 0;
		const name =
			commRaw?.trim() ||
			statRaw.slice(statRaw.indexOf("(") + 1, rparen) ||
			`pid-${pid}`;

		procs.push({
			pid,
			name,
			cpuPct,
			memPct,
			rssBytes,
			jiffies: procJiffies,
			key,
		});
	}

	throwIfAborted(signal);
	if (jiffiesState) {
		jiffiesState.prevTotalCpuJiffies = totalCpuJiffies;
		jiffiesState.prevProcJiffies = nextProcMap;
	}

	procs.sort((a, b) =>
		b.cpuPct !== a.cpuPct ? b.cpuPct - a.cpuPct : b.rssBytes - a.rssBytes,
	);
	return procs
		.slice(0, limit)
		.map(({ pid, name, cpuPct, memPct, rssBytes }) => ({
			pid,
			name,
			cpuPct,
			memPct,
			rssBytes,
		}));
}

export async function collectSystemdHealth(
	runner: CommandRunner,
	hasSystemd: boolean,
	hasJournalctl: boolean,
	signal?: AbortSignal,
): Promise<SystemdHealthSummary> {
	throwIfAborted(signal);
	if (!hasSystemd) {
		return {
			failedUnits: [],
			bootTimeMs: null,
			bootState: "unavailable",
			slowUnits: [],
			journalUsageBytes: 0,
		};
	}

	const failedUnits: string[] = [];
	const failedRes = await runner.run(
		["systemctl", "--failed", "--output=json", "--no-pager"],
		{ timeoutMs: 2500, signal },
	);
	throwIfAborted(signal, failedRes.cancelled);
	if (failedRes.exitCode === 0) {
		try {
			const parsed = JSON.parse(failedRes.stdout || "[]") as Array<{
				unit?: string;
			}>;
			for (const item of parsed) {
				if (item.unit) failedUnits.push(item.unit);
			}
		} catch {
			// Ignore JSON parse fallback.
		}
	}

	let bootTimeMs: number | null = null;
	let bootState: SystemdHealthSummary["bootState"] = "unavailable";
	const slowUnits: Array<{ unit: string; ms: number }> = [];

	const analyzeRes = await runner.run(["systemd-analyze", "time"], {
		timeoutMs: 2500,
		signal,
	});
	throwIfAborted(signal, analyzeRes.cancelled);
	if (analyzeRes.exitCode === 0) {
		bootState = "ready";
		const match = analyzeRes.stdout.match(/=\s*([\d.]+)(ms|s|min)/);
		if (match?.[1] && match[2]) {
			const val = Number(match[1]);
			bootTimeMs =
				match[2] === "ms"
					? Math.round(val)
					: match[2] === "min"
						? Math.round(val * 60_000)
						: Math.round(val * 1000);
		}
		const blameRes = await runner.run(
			["systemd-analyze", "blame", "--no-pager"],
			{
				timeoutMs: 2500,
				signal,
			},
		);
		throwIfAborted(signal, blameRes.cancelled);
		if (blameRes.exitCode === 0) {
			for (const line of blameRes.stdout.split("\n").slice(0, 10)) {
				const bm = line.trim().match(/^([\d.]+)(ms|s)\s+(\S+)$/);
				if (bm?.[1] && bm[2] && bm[3]) {
					const ms =
						bm[2] === "ms"
							? Math.round(Number(bm[1]))
							: Math.round(Number(bm[1]) * 1000);
					slowUnits.push({ unit: bm[3], ms });
				}
			}
		}
	} else if (
		/not yet finished/i.test(`${analyzeRes.stdout}\n${analyzeRes.stderr}`)
	) {
		bootState = "booting";
	}

	const journalUsageBytes = await probeJournalDiskUsage(runner, hasJournalctl, {
		timeoutMs: 2000,
		signal,
	});
	throwIfAborted(signal);

	return {
		failedUnits,
		bootTimeMs,
		bootState,
		slowUnits,
		journalUsageBytes,
	};
}

export function classifyDiskFreeSeverity(
	freeBytes: number,
	totalBytes: number,
): "ok" | "warn" | "critical" {
	const FIVE_GB = 5 * 1024 * 1024 * 1024;
	const TWENTY_GB = 20 * 1024 * 1024 * 1024;
	if (freeBytes < FIVE_GB) return "critical";
	if (totalBytes > 0 && freeBytes / totalBytes < 0.1 && freeBytes < TWENTY_GB) {
		return "warn";
	}
	return "ok";
}
