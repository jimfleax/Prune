/**
 * @file telemetry.ts
 * @description Shared DTOs for real-time and historical host telemetry snapshots (CPU, memory, PSI, I/O, thermals, systemd).
 * @architecture Shared schema in `src/shared/schemas/` consumed by `src/bun/domains/telemetry/` and `src/mainview/features/telemetry/`.
 * @agent_note Temperatures are represented in millidegrees Celsius (`tempMaxMc`, `tempLimitMc`) to match Linux sysfs hwmon units.
 */

import type { InspectorMetadata } from "./system";

/** Single process resource usage sample. */
export interface ProcessMetric {
	pid: number;
	name: string;
	cpuPct: number;
	memPct?: number;
	rssBytes: number;
}

export interface FanMetric {
	label: string;
	rpm: number;
}

interface SlowBootUnit {
	unit: string;
	ms: number;
}

/** Point-in-time host telemetry snapshot sampled from `/proc`, `/sys`, and `systemd`. */
export interface TelemetrySnapshot {
	ts: number;
	cpuPct: number;
	perCorePct: number[];
	loadAvg: [number, number, number];
	memUsedBytes: number;
	memAvailBytes: number;
	memTotalBytes: number;
	swapUsedBytes: number;
	swapTotalBytes: number;
	psiCpuSome: number | null;
	psiMemSome: number | null;
	psiIoSome: number | null;
	diskReadBps: number;
	diskWriteBps: number;
	netRxBps: number;
	netTxBps: number;
	tempMaxMc: number;
	tempLimitMc?: number | null;
	fans?: FanMetric[];
	fanMaxRpm?: number | null;
	topProcesses: ProcessMetric[];
	failedUnits: string[];
	bootTimeMs?: number | null;
	bootState?: "ready" | "booting" | "unavailable";
	slowUnits?: SlowBootUnit[];
	journalUsageBytes: number;
	inspector: InspectorMetadata;
}
