import type { SettingsDto } from "#shared/schemas/system.ts";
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
