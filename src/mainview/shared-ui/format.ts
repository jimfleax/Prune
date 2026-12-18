/**
 * @file format.ts
 * @description Pure UI formatting utilities for class names, byte sizes, transfer rates, durations, timestamps, and domain/job/error labels.
 * @architecture Consumed across `shared-ui` and `features/*` to keep human-readable labels and metric formatting consistent.
 * @agent_note Keep all formatters pure and side-effect-free; update `ERROR_TITLES` or `JOB_KIND_LABELS` when adding new backend codes.
 */

import { type ClassValue, clsx } from "clsx";
import { twMerge } from "tailwind-merge";
import type { PruneErrorCode } from "#shared/errors.ts";
import type {
	AccountingBasis,
	CancelMode,
	DomainId,
	JobLane,
	JobPhase,
	JobStatus,
	SettingsDto,
} from "#shared/schemas/system.ts";

/**
 * Merges conditional class names using `clsx` and resolves Tailwind CSS conflicts via `tailwind-merge`.
 * @param inputs - Class values, arrays, or conditional objects.
 * @returns Merged class string.
 */
export function cn(...inputs: ClassValue[]): string {
	return twMerge(clsx(inputs));
}

/**
 * Formats a byte count into a human-readable binary unit string (`B` through `TB`).
 * @param bytes - Non-negative byte count.
 * @returns Formatted size string, or `"0 B"` for non-positive/non-finite values.
 */
export function formatBytes(bytes: number): string {
	if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
	const units = ["B", "KB", "MB", "GB", "TB"];
	let val = bytes;
	let idx = 0;
	while (val >= 1024 && idx < units.length - 1) {
		val /= 1024;
		idx += 1;
	}
	const digits = idx === 0 ? 0 : val >= 100 ? 0 : val >= 10 ? 1 : 2;
	return `${val.toFixed(digits)} ${units[idx]}`;
}

export function formatBps(bps: number): string {
	if (!Number.isFinite(bps) || bps <= 0) return "0 B/s";
	return `${formatBytes(bps)}/s`;
}

export function formatDurationMs(ms: number | null | undefined): string {
	if (ms === null || ms === undefined || !Number.isFinite(ms)) return "—";
	if (ms < 1000) return `${Math.round(ms)} ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)} s`;
	const min = Math.floor(sec / 60);
	const remSec = Math.round(sec % 60);
	return `${min}m ${remSec}s`;
}

export function formatTimestamp(ts: number | null | undefined): string {
	if (!ts) return "Never";
	return new Date(ts).toLocaleString();
}

export function formatRemainingCountdown(ms: number | null): string {
	if (ms === null || ms <= 0) return "00:00";
	const totalSec = Math.ceil(ms / 1000);
	const mins = Math.floor(totalSec / 60);
	const secs = totalSec % 60;
	return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

export function mapReducedMotion(
	setting: SettingsDto["reducedMotion"] | undefined,
): "user" | "always" | "never" {
	if (setting === "on") return "always";
	if (setting === "off") return "never";
	return "user";
}

const ERROR_TITLES: Record<PruneErrorCode, string> = {
	ValidationError: "Invalid Request",
	PolkitDenied: "Authorization Cancelled",
	AgentMissing: "Password Prompt Unavailable",
	HelperNotInstalled: "Admin Helper Needed",
	LockBusy: "Another Task Is Busy",
	ImmutableOs: "System Files Are Read-Only",
	LowSpace: "Not Enough Free Disk Space",
	BatteryLow: "Battery Too Low",
	AcRequired: "Plug In Power Adapter",
	CommitGuarded: "Update In Progress",
	PreviewDrifted: "Files Changed Since Scan",
	QueueFull: "Too Many Queued Tasks",
	NotFound: "Item Not Found",
	Cancelled: "Task Cancelled",
	Timeout: "Task Timed Out",
	CommandFailed: "Task Failed",
	InternalError: "Unexpected Error",
};

/**
 * Translates an internal RPC error code into a clear, human-readable alert title.
 * @param code - Error code from `#shared/errors.ts` or fallback string.
 * @returns Human-readable alert title.
 */
export function formatErrorTitle(code: PruneErrorCode | string): string {
	return ERROR_TITLES[code as PruneErrorCode] ?? "Something Went Wrong";
}

const JOB_KIND_LABELS: Record<string, string> = {
	smart_scan: "Smart System Scan",
	one_tap_optimize: "One-Tap Optimization",
	storage_scan: "Disk Space Scan",
	trash_stage: "Move to Prune Trash",
	trash_restore: "Restore from Trash",
	trash_purge: "Delete Trash Permanently",
	cleanup_preview: "Cleanup Scan",
	cleanup_apply: "System Cleanup",
	update_check: "Check for Updates",
	pkg_upgrade: "Install Updates",
	firmware_check: "Check Firmware",
	firmware_apply: "Install Firmware",
};

/**
 * Translates a backend job kind identifier into a readable task name.
 */
export function formatJobKind(kind: string): string {
	return JOB_KIND_LABELS[kind] ?? kind.replaceAll("_", " ");
}

const JOB_STATUS_LABELS: Record<JobStatus, string> = {
	queued: "Queued",
	running: "Running",
	"waiting-for-lock": "Waiting",
	cancelling: "Stopping",
	succeeded: "Done",
	failed: "Failed",
	cancelled: "Cancelled",
	interrupted: "Interrupted",
};

/**
 * Formats a background task status for UI badges.
 */
export function formatJobStatus(status: JobStatus): string {
	return JOB_STATUS_LABELS[status] ?? status;
}

const JOB_PHASE_LABELS: Record<JobPhase, string> = {
	preparing: "Preparing",
	committing: "Applying",
	verifying: "Verifying",
};

/**
 * Formats a background task execution phase for UI badges.
 */
export function formatJobPhase(phase: JobPhase): string {
	return JOB_PHASE_LABELS[phase] ?? phase;
}

const JOB_LANE_LABELS: Record<JobLane, string> = {
	telemetry: "monitor",
	scan: "scan",
	probe: "check",
	mutation: "change",
};

/**
 * Formats a job queue lane into a short, readable tag.
 */
export function formatJobLane(lane: JobLane): string {
	return JOB_LANE_LABELS[lane] ?? lane;
}

const CANCEL_MODE_LABELS: Record<CancelMode, string> = {
	immediate: "Can stop anytime",
	"commit-guarded": "Protected while applying",
};

/**
 * Formats a job's cancellation policy for the inspector.
 */
export function formatCancelMode(mode: CancelMode): string {
	return CANCEL_MODE_LABELS[mode] ?? mode;
}

const ACCOUNTING_BASIS_LABELS: Record<AccountingBasis, string> = {
	allocated: "Actual disk space used",
	apparent: "Logical file size",
	"repo-reported": "Reported by software source",
	procfs: "Live system data",
};

/**
 * Explains how a size or metric was measured in plain language.
 */
export function formatAccountingBasis(basis: AccountingBasis): string {
	return ACCOUNTING_BASIS_LABELS[basis] ?? basis;
}

const DOMAIN_LABELS: Record<DomainId, string> = {
	overview: "Overview",
	storage: "Storage",
	cleaner: "Cleaner",
	telemetry: "System Monitor",
	updates: "Updates",
	"firmware-drivers": "Firmware & Drivers",
};

/**
 * Formats a backend domain identifier for user-facing views.
 */
export function formatDomainLabel(domain: DomainId): string {
	return DOMAIN_LABELS[domain] ?? domain;
}

/**
 * Formats an action history status badge cleanly.
 */
export function formatHistoryStatus(
	status: "succeeded" | "failed" | "cancelled",
): string {
	if (status === "succeeded") return "Done";
	if (status === "failed") return "Failed";
	return "Cancelled";
}
