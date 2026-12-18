/**
 * @file overview.ts
 * @description Shared DTOs for the system health overview summary and One-Tap Optimize workflow progress.
 * @architecture Shared schema in `src/shared/schemas/` consumed by `src/bun/domains/overview/` and `src/mainview/features/overview/`.
 * @agent_note `OneTapStepId` order and status values are mirrored by the overview UI stepper.
 */

import type { InspectorMetadata } from "./system";

/** High-level system health classification displayed on the overview dashboard. */
export type SystemHealthStatus = "Healthy" | "Attention" | "Action Needed";

/** Aggregated system health snapshot combining storage, updates, firmware, and systemd status. */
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

/** Ordered step identifiers for the One-Tap Optimize pipeline. */
export type OneTapStepId =
	| "scan_diagnose"
	| "update_native"
	| "update_flatpak"
	| "clean_safe_priv"
	| "clean_safe_unpriv"
	| "verify_health";

type OneTapStepStatus =
	"pending" | "running" | "succeeded" | "skipped" | "failed" | "cancelled";

/** Execution state of an individual One-Tap Optimize step. */
export interface OneTapStepRecord {
	id: OneTapStepId;
	label: string;
	status: OneTapStepStatus;
	detail?: string;
	bytesFreed?: number;
	itemsAffected?: number;
}

type OneTapRunPhase =
	"scanning" | "optimizing" | "completed" | "cancelled" | "failed";

/** Live or completed report for a One-Tap Optimize run. */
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
