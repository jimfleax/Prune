export interface CpuTicksSample {
	total: number;
	idle: number;
	perCore: Array<{ total: number; idle: number }>;
}

export interface TelemetryFs {
	readText(path: string, signal?: AbortSignal): Promise<string | null>;
	listDir(path: string, signal?: AbortSignal): Promise<string[]>;
}

export interface SystemdHealthSummary {
	failedUnits: string[];
	bootTimeMs: number | null;
	bootState: "ready" | "booting" | "unavailable";
	slowUnits: Array<{ unit: string; ms: number }>;
	journalUsageBytes: number;
}
