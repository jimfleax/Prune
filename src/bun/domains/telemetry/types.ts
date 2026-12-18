/**
 * @file types.ts
 * @description Internal TypeScript interfaces for CPU tick samples, injectable filesystem probes, and systemd health summaries.
 * @architecture Domain-local type definitions shared between `probes.ts` and `service.ts`.
 * @agent_note Keep RPC-facing telemetry DTOs in `src/shared/schemas/telemetry.ts`; this file is for backend-internal types only.
 */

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
