import type { InspectorMetadata } from "./system";

export type SystemHealthStatus = "Healthy" | "Attention" | "Action Needed";

export interface OverviewSummary {
	status: SystemHealthStatus;
	statusReason: string;
	safeReclaimableBytes: number;
	pendingUpdatesCount: number;
	diskFreeBytes: number;
	diskTotalBytes: number;
	failedUnitsCount: number;
	firmwareUpdatesCount: number;
	rebootRequired: boolean;
	snapshotConfigured: boolean;
	scannedAt: number;
	inspector: InspectorMetadata;
}

export type OneTapStepId =
	| "scan_diagnose"
	| "update_native"
	| "update_flatpak"
	| "clean_safe_priv"
	| "clean_safe_unpriv"
	| "verify_health";

export type OneTapStepStatus =
	"pending" | "running" | "succeeded" | "skipped" | "failed" | "cancelled";

export interface OneTapStepRecord {
	id: OneTapStepId;
	label: string;
	status: OneTapStepStatus;
	detail?: string;
	bytesFreed?: number;
	itemsAffected?: number;
}

export type OneTapRunPhase =
	"scanning" | "optimizing" | "completed" | "cancelled" | "failed";

export interface OneTapOptimizeReport {
	jobId: string;
	phase: OneTapRunPhase;
	progressPct: number;
	currentStepId: OneTapStepId | null;
	steps: OneTapStepRecord[];
	updatedPackagesCount: number;
	freedBytes: number;
	skippedCount: number;
	failedCount: number;
	noOp: boolean;
	errorCode?: string;
	errorMessage?: string;
	startedAt: number;
	finishedAt?: number;
}
