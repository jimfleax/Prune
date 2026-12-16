import type { InspectorMetadata } from "./system";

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

export interface SlowBootUnit {
	unit: string;
	ms: number;
}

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
