/**
 * @file nav-items.ts
 * @description Central registry of primary and secondary navigation tabs, icons, titles, and command-palette keywords.
 * @architecture Consumed by `SidebarNav.tsx`, `CommandPalette.tsx`, `ContextMenu.tsx`, and `shell-store.ts` as the single source of truth for routes.
 * @agent_note Keep `PRIMARY_NAV` and `SECONDARY_NAV` aligned with `NavTabId` in `shell-store.ts`.
 */

import {
	ArchiveRestore,
	BrushCleaning,
	ChartPie,
	CircleArrowDown,
	Gauge,
	HeartPulse,
	type LucideIcon,
	Microchip,
	SlidersHorizontal,
} from "lucide-react";
import type { NavTabId } from "./AppContext";

/** Metadata describing a single navigation destination in the shell and command palette. */
export interface NavItem {
	id: NavTabId;
	label: string;
	title: string;
	group: "primary" | "secondary";
	icon: LucideIcon;
	commandLabel: string;
	keywords: string;
}

export const PRIMARY_NAV: readonly NavItem[] = [
	{
		id: "overview",
		label: "Overview",
		title: "Overview",
		group: "primary",
		icon: Gauge,
		commandLabel: "Go to Overview & Smart Scan",
		keywords: "home dashboard health summary",
	},
	{
		id: "storage",
		label: "Storage",
		title: "Storage Insights",
		group: "primary",
		icon: ChartPie,
		commandLabel: "Go to Storage Insights",
		keywords: "disk treemap btrfs subvolumes large files",
	},
	{
		id: "cleaner",
		label: "Cleaner",
		title: "Safe Cleaner",
		group: "primary",
		icon: BrushCleaning,
		commandLabel: "Go to Safe Cleaner",
		keywords: "cache thumbnails browsers orphans coredumps downloads",
	},
	{
		id: "telemetry",
		label: "System Monitor",
		title: "System Monitor",
		group: "primary",
		icon: HeartPulse,
		commandLabel: "Go to System Monitor & Services",
		keywords:
			"telemetry cpu ram swap psi disk net thermal fan processes boot systemd",
	},
	{
		id: "updates",
		label: "Updates",
		title: "System Updates",
		group: "primary",
		icon: CircleArrowDown,
		commandLabel: "Go to System & App Updates",
		keywords: "dnf apt pacman flatpak snapper timeshift upgrade",
	},
	{
		id: "firmware-drivers",
		label: "Firmware & Drivers",
		title: "Firmware & Drivers",
		group: "primary",
		icon: Microchip,
		commandLabel: "Go to Firmware & Drivers",
		keywords: "fwupdmgr lvfs bios kernel gpu pci secure boot",
	},
];

export const SECONDARY_NAV: readonly NavItem[] = [
	{
		id: "trash-history",
		label: "Trash & History",
		title: "Trash & History",
		group: "secondary",
		icon: ArchiveRestore,
		commandLabel: "Go to Trash & Action History",
		keywords: "staging restore rollback audit timeline",
	},
	{
		id: "settings",
		label: "Settings",
		title: "Settings",
		group: "secondary",
		icon: SlidersHorizontal,
		commandLabel: "Go to Settings & Maintenance",
		keywords: "theme dark light reduced motion density tray lease compact",
	},
];

export const ALL_NAV_ITEMS: readonly NavItem[] = [
	...PRIMARY_NAV,
	...SECONDARY_NAV,
];

export const TAB_TITLES: Record<NavTabId, string> = ALL_NAV_ITEMS.reduce(
	(acc, item) => {
		acc[item.id] = item.title;
		return acc;
	},
	{} as Record<NavTabId, string>,
);

export const NAV_ICON_BY_ID: Record<NavTabId, LucideIcon> =
	ALL_NAV_ITEMS.reduce(
		(acc, item) => {
			acc[item.id] = item.icon;
			return acc;
		},
		{} as Record<NavTabId, LucideIcon>,
	);

/**
 * Computes the target navigation tab when stepping sequentially with keyboard arrows.
 */
export function getNextNavTab(current: NavTabId, direction: 1 | -1): NavTabId {
	const index = ALL_NAV_ITEMS.findIndex((item) => item.id === current);
	if (index === -1) return ALL_NAV_ITEMS[0]?.id ?? current;
	const nextIndex =
		(index + direction + ALL_NAV_ITEMS.length) % ALL_NAV_ITEMS.length;
	return ALL_NAV_ITEMS[nextIndex]?.id ?? current;
}
