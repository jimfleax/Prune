/**
 * @file settings-meta.ts
 * @description Pure metadata, option lists, patch validation, and motion-preview helpers for the settings feature.
 * @architecture Shared logic module in `src/mainview/features/settings/` consumed by `SettingsPanel`, `SettingsPreviews`, and `SettingsPanel.test.ts`.
 * @agent_note Keep free of React/DOM imports so `SettingsPanel.test.ts` can run in pure Bun.
 */
import type {
	DatabaseMaintenanceStats,
	DiagnosticsExportResult,
	SettingsDto,
} from "#shared/schemas/system.ts";
import { formatBytes } from "../../shared-ui/format";
import {
	MOTION_TOKEN_DEFAULTS,
	resolveReducedMotion,
	SPRING_TRANSITION,
} from "../../shared-ui/primitives";

export type SettingsTabId = "appearance" | "security" | "data";

export interface SettingsTabMeta {
	id: SettingsTabId;
	label: string;
	description: string;
}

export const SETTINGS_TABS: readonly SettingsTabMeta[] = [
	{
		id: "appearance",
		label: "Appearance & Motion",
		description: "Theme, row spacing, and animation preferences",
	},
	{
		id: "security",
		label: "Security & Behavior",
		description: "Admin timeout, restore points, trash retention, and tray",
	},
	{
		id: "data",
		label: "Data & Diagnostics",
		description: "Database storage, compaction, and redacted reports",
	},
] as const;

export const REDUCED_MOTION_OPTIONS: readonly {
	value: SettingsDto["reducedMotion"];
	label: string;
}[] = [
	{ value: "auto", label: "Auto" },
	{ value: "on", label: "On" },
	{ value: "off", label: "Off" },
] as const;

export const PRIVILEGE_TIMEOUT_OPTIONS: readonly {
	value: SettingsDto["privilegeLeaseTimeout"];
	label: string;
}[] = [
	{ value: "after-task", label: "After task" },
	{ value: "5m", label: "5 min" },
	{ value: "10m", label: "10 min" },
	{ value: "15m", label: "15 min" },
] as const;

export const TRASH_PURGE_OPTIONS: readonly {
	value: SettingsDto["trashAutoPurge"];
	label: string;
}[] = [
	{ value: "off", label: "Off" },
	{ value: "14d", label: "14 days" },
	{ value: "30d", label: "30 days" },
	{ value: "90d", label: "90 days" },
] as const;

export const DENSITY_PREVIEW_ROWS: readonly {
	id: string;
	label: string;
	sizeLabel: string;
}[] = [
	{ id: "cache", label: "Package Cache", sizeLabel: "412 MB" },
	{ id: "browser", label: "Browser Cache", sizeLabel: "128 MB" },
	{ id: "journal", label: "System Logs", sizeLabel: "64 MB" },
	{ id: "thumbs", label: "Thumbnails", sizeLabel: "18 MB" },
] as const;

export interface MotionPreviewDescriptor {
	isReduced: boolean;
	effectiveLabel: string;
	tone: "ok" | "info";
	panelMs: number;
	microMs: number;
	numberMs: number;
	tokenSummary: string;
}

export function getMotionPreviewDescriptor(
	setting: SettingsDto["reducedMotion"],
	osPrefersReduced: boolean,
	measured?: { panelMs?: number; microMs?: number; numberMs?: number },
): MotionPreviewDescriptor {
	const isReduced = resolveReducedMotion(setting, osPrefersReduced);

	const effectiveLabel =
		setting === "on"
			? "Reduced (Forced)"
			: setting === "off"
				? "Full Motion (Forced)"
				: isReduced
					? "Reduced (Following OS)"
					: "Full Motion (Following OS)";

	const fallbackPanelMs = isReduced
		? MOTION_TOKEN_DEFAULTS.reducedPanelMs
		: MOTION_TOKEN_DEFAULTS.panelMs;
	const fallbackMicroMs = isReduced
		? MOTION_TOKEN_DEFAULTS.reducedMicroMs
		: MOTION_TOKEN_DEFAULTS.microMs;
	const fallbackNumberMs = isReduced
		? MOTION_TOKEN_DEFAULTS.reducedNumberMs
		: MOTION_TOKEN_DEFAULTS.numberMs;

	const panelMs = measured?.panelMs ?? fallbackPanelMs;
	const microMs = measured?.microMs ?? fallbackMicroMs;
	const numberMs = measured?.numberMs ?? fallbackNumberMs;

	const tokenSummary = isReduced
		? `panel ${panelMs}ms · micro ${microMs}ms · number ${numberMs}ms`
		: `spring ${SPRING_TRANSITION.stiffness}/${SPRING_TRANSITION.damping} · panel ${panelMs}ms · micro ${microMs}ms`;

	return {
		isReduced,
		effectiveLabel,
		tone: isReduced ? "info" : "ok",
		panelMs,
		microMs,
		numberMs,
		tokenSummary,
	};
}

export const MOTION_PREVIEW_BALL_SIZE_PX = 16;

const SETTINGS_ENUM_ALLOWED: {
	[K in
		| "theme"
		| "density"
		| "reducedMotion"
		| "privilegeLeaseTimeout"
		| "trashAutoPurge"]: readonly SettingsDto[K][];
} = {
	theme: ["dark", "light"],
	density: ["comfortable", "compact"],
	reducedMotion: ["auto", "on", "off"],
	privilegeLeaseTimeout: ["after-task", "5m", "10m", "15m"],
	trashAutoPurge: ["off", "14d", "30d", "90d"],
};

const SETTINGS_BOOLEAN_KEYS = ["snapshotsDefaultOn", "keepInTray"] as const;

export interface SettingsPatchValidationResult {
	valid: boolean;
	patch: Partial<SettingsDto>;
	errors: string[];
}

/** Validates and sanitizes an untrusted settings patch against allowed enum and boolean schemas. */
export function validateSettingsPatch(
	raw: Record<string, unknown>,
): SettingsPatchValidationResult {
	const patch: Partial<SettingsDto> = {};
	const errors: string[] = [];

	for (const [key, allowed] of Object.entries(SETTINGS_ENUM_ALLOWED) as Array<
		[keyof typeof SETTINGS_ENUM_ALLOWED, readonly string[]]
	>) {
		const value = raw[key];
		if (value === undefined) continue;
		if (typeof value === "string" && allowed.includes(value)) {
			(patch as Record<string, unknown>)[key] = value;
		} else {
			errors.push(`Invalid ${key}: ${String(value)}`);
		}
	}

	for (const key of SETTINGS_BOOLEAN_KEYS) {
		const value = raw[key];
		if (value === undefined) continue;
		if (typeof value === "boolean") {
			patch[key] = value;
		} else {
			errors.push(`Invalid ${key}: expected boolean`);
		}
	}

	return { valid: errors.length === 0, patch, errors };
}

export interface AppliedSettingsPatch {
	next: SettingsDto;
	changed: boolean;
	errors: string[];
}

/** Applies a validated settings patch immutably onto current settings and reports whether any field changed. */
export function applySettingsPatch(
	current: SettingsDto,
	raw: Record<string, unknown>,
): AppliedSettingsPatch {
	const { patch, errors } = validateSettingsPatch(raw);
	const next: SettingsDto = { ...current, ...patch };
	const changed = (Object.keys(patch) as Array<keyof SettingsDto>).some(
		(key) => next[key] !== current[key],
	);
	return { next, changed, errors };
}

/** Resolves a settings tab identifier, falling back to `"appearance"` when unknown. */
export function resolveSettingsTab(tab: string | undefined): SettingsTabId {
	if (SETTINGS_TABS.some((t) => t.id === tab)) {
		return tab as SettingsTabId;
	}
	return "appearance";
}

export interface DatabaseActionDescriptors {
	status: "loading" | "error" | "ready";
	errorMessage: string | null;
	totalDbBytes: number | null;
	totalDbLabel: string | null;
	statCards: Array<{ label: string; value: string }>;
	compactAction: {
		label: string;
		disabled: boolean;
		busy: boolean;
	};
	exportAction: {
		label: string;
		disabled: boolean;
		hasResult: boolean;
	};
}

/** Builds view-model descriptors and action labels for the Data & Diagnostics settings tab. */
export function getDatabaseActionDescriptors(input: {
	dbStats: DatabaseMaintenanceStats | null;
	dbStatsError: string | null;
	compacting: boolean;
	exportResult: DiagnosticsExportResult | null;
}): DatabaseActionDescriptors {
	const { dbStats, dbStatsError, compacting, exportResult } = input;
	const totalDbBytes = dbStats
		? dbStats.dbSizeBytes + dbStats.walSizeBytes
		: null;
	const statCards = dbStats
		? [
				{ label: "Tasks", value: String(dbStats.jobCount) },
				{ label: "Logs", value: String(dbStats.logCount) },
				{ label: "Monitor points", value: String(dbStats.telemetryCount) },
				{ label: "History", value: String(dbStats.historyCount) },
				{ label: "Trash items", value: String(dbStats.trashCount) },
				{ label: "Temp journal", value: formatBytes(dbStats.walSizeBytes) },
			]
		: [];

	return {
		status: dbStats ? "ready" : dbStatsError ? "error" : "loading",
		errorMessage: dbStats ? null : dbStatsError,
		totalDbBytes,
		totalDbLabel: totalDbBytes !== null ? formatBytes(totalDbBytes) : null,
		statCards,
		compactAction: {
			label: compacting ? "Compacting..." : "Clean Up & Compact App Data",
			disabled: compacting,
			busy: compacting,
		},
		exportAction: {
			label: "Export Diagnostics Report",
			disabled: false,
			hasResult: Boolean(exportResult),
		},
	};
}

export interface MotionPreviewState {
	setting: SettingsDto["reducedMotion"];
	atEnd: boolean;
	runCount: number;
}

export type MotionPreviewEvent =
	| { type: "replay" }
	| { type: "setting"; setting: SettingsDto["reducedMotion"] };

/** Creates initial state for the interactive reduced-motion preview track. */
export function createMotionPreviewState(
	setting: SettingsDto["reducedMotion"],
): MotionPreviewState {
	return { setting, atEnd: false, runCount: 0 };
}

/** Advances motion preview state on replay interaction or reduced-motion setting change. */
export function stepMotionPreview(
	state: MotionPreviewState,
	event: MotionPreviewEvent,
): MotionPreviewState {
	if (event.type === "setting") {
		if (event.setting === state.setting) return state;
		return {
			setting: event.setting,
			atEnd: !state.atEnd,
			runCount: state.runCount + 1,
		};
	}
	return {
		setting: state.setting,
		atEnd: !state.atEnd,
		runCount: state.runCount + 1,
	};
}

/** Computes animation key, endpoints, and transition config for the motion preview ball. */
export function getMotionBallAnimationSpec(
	descriptor: MotionPreviewDescriptor,
	atEnd: boolean,
	trackWidth: number,
	runCount: number,
) {
	const travelPx = Math.max(0, trackWidth - MOTION_PREVIEW_BALL_SIZE_PX);
	const targetX = atEnd ? travelPx : 0;
	return {
		travelPx,
		targetX,
		motionKey: descriptor.isReduced ? `reduced-${runCount}` : "motion",
		initial: descriptor.isReduced
			? ({ x: targetX, opacity: 0.35 } as const)
			: (false as const),
		animate: { x: targetX, opacity: 1 },
		transition: descriptor.isReduced
			? {
					x: { duration: 0 },
					opacity: {
						duration: descriptor.panelMs / 1000,
						ease: MOTION_TOKEN_DEFAULTS.easeCubicBezier,
					},
				}
			: SPRING_TRANSITION,
		endpointLabel: atEnd ? "Target (B)" : "Origin (A)",
		tickTargetMs: atEnd ? descriptor.panelMs : 0,
	};
}
