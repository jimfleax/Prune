/**
 * @file SidebarNav.tsx
 * @description Collapsible left navigation rail with keyboard traversal, command-palette trigger, and contextual privilege/job footer.
 * @architecture Consumes navigation definitions from `./nav-items`, formats status via `./format`, and persists collapse preference in `localStorage`.
 * @agent_note Viewports narrower than `SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX` force icon-rail mode regardless of stored preference.
 */

import {
	Activity,
	Lock,
	PanelLeftClose,
	PanelLeftOpen,
	ScanSearch,
	Search,
	ShieldAlert,
	Trash2,
	Unlock,
	WifiOff,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type {
	JobRecord,
	PrivilegeStatusDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import type { NavTabId } from "./AppContext";
import { useContextMenu } from "./ContextMenu";
import {
	cn,
	formatBytes,
	formatJobKind,
	formatRemainingCountdown,
} from "./format";
import {
	ALL_NAV_ITEMS,
	type NavItem,
	PRIMARY_NAV,
	SECONDARY_NAV,
} from "./nav-items";
import {
	Kbd,
	SPRING_TRANSITION,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	useReducedMotionPreference,
	useTokenDurationSec,
} from "./primitives";

export const SIDEBAR_STORAGE_KEY = "prune.ui.sidebarCollapsed";
export const SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX = 1080;

type SidebarFooterActionKind =
	"lock" | "setup" | "jobs" | "trash" | "scan" | "none";

type SidebarFooterKind =
	| "commit-guarded"
	| "in-use"
	| "unlocked"
	| "setup"
	| "active-job"
	| "trash"
	| "offline"
	| "scan";

export interface SidebarFooterInput {
	privilegeStatus: PrivilegeStatusDto | null;
	capabilities: SystemCapabilities | null;
	trashSummary: { pendingCount: number; totalBytes: number };
	networkOnline: boolean;
	activeJob?: JobRecord | null;
}

export interface SidebarFooterMeta {
	kind: SidebarFooterKind;
	label: string;
	detail: string;
	dotClass: string | null;
	textClass: string;
	actionKind: SidebarFooterActionKind;
	actionLabel: "Lock" | "Enable" | "Tasks" | "Review" | "Run" | null;
	tooltip: string;
}

export interface SidebarCollapseControlMeta {
	isNarrowViewport: boolean;
	isCollapsed: boolean;
	canToggle: boolean;
	tooltip: string;
}

/**
 * Returns whether manual sidebar collapse toggling is permitted at the given viewport width.
 * @param viewportWidth - Current window inner width in pixels.
 * @returns `true` when the viewport is wide enough for manual collapse control.
 */
export function canToggleSidebarCollapse(viewportWidth: number): boolean {
	return viewportWidth >= SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX;
}

/**
 * Resolves whether the navigation rail should render in collapsed icon-rail mode.
 * @param manualCollapsed - User's persisted collapse preference.
 * @param viewportWidth - Current window inner width in pixels.
 * @returns `true` if the sidebar should render collapsed.
 */
export function resolveEffectiveCollapsed(
	manualCollapsed: boolean,
	viewportWidth: number,
): boolean {
	if (!canToggleSidebarCollapse(viewportWidth)) {
		return true;
	}
	return manualCollapsed;
}

/**
 * Derives effective collapse state and toggle tooltip metadata for the sidebar rail.
 */
export function getCollapseControlMeta(
	manualCollapsed: boolean,
	viewportWidth: number,
): SidebarCollapseControlMeta {
	const canToggle = canToggleSidebarCollapse(viewportWidth);
	const isNarrowViewport = !canToggle;
	const isCollapsed = resolveEffectiveCollapsed(manualCollapsed, viewportWidth);
	const tooltip = isNarrowViewport
		? "Sidebar auto-collapses on narrow windows"
		: isCollapsed
			? "Expand sidebar"
			: "Collapse sidebar";
	return { isNarrowViewport, isCollapsed, canToggle, tooltip };
}

/**
 * Resolves the highest-priority adaptive footer slot metadata from live shell state.
 */
export function getSidebarFooterMeta({
	privilegeStatus,
	capabilities,
	trashSummary,
	networkOnline,
	activeJob = null,
}: SidebarFooterInput): SidebarFooterMeta {
	const state = privilegeStatus?.state ?? "unavailable";
	const commitGuarded = Boolean(privilegeStatus?.commitGuardedActive);
	const inUse = Boolean(privilegeStatus?.inUse);
	const isImmutable = Boolean(capabilities?.isImmutableOs);

	if (commitGuarded) {
		return {
			kind: "commit-guarded",
			label: "Update In Progress",
			detail: "Protected session",
			dotClass: "bg-[var(--signal-warn)]",
			textClass: "text-[var(--signal-warn)]",
			actionKind: "none",
			actionLabel: null,
			tooltip:
				"Locked while a system or firmware update is being applied so nothing interrupts it.",
		};
	}

	if (inUse) {
		return {
			kind: "in-use",
			label: "Admin Task Running",
			detail: "Auto-locks when done",
			dotClass: "bg-[var(--accent-prune)]",
			textClass: "text-[var(--accent-prune)]",
			actionKind: "none",
			actionLabel: null,
			tooltip:
				"An admin task is running; access will lock automatically when it finishes.",
		};
	}

	if (state === "unlocked") {
		const hasRemaining =
			typeof privilegeStatus?.remainingMs === "number" &&
			privilegeStatus.remainingMs > 0;
		return {
			kind: "unlocked",
			label: "Admin Unlocked",
			detail: hasRemaining
				? `Locks in ${formatRemainingCountdown(privilegeStatus?.remainingMs ?? null)}`
				: "Temporary session",
			dotClass: "bg-[var(--signal-ok)]",
			textClass: "text-[var(--signal-ok)]",
			actionKind: "lock",
			actionLabel: "Lock",
			tooltip: "Admin access is temporarily unlocked. Click to lock it now.",
		};
	}

	if (
		state === "unavailable" &&
		capabilities !== null &&
		!capabilities.hasHelperInstalled &&
		!isImmutable
	) {
		return {
			kind: "setup",
			label: "Permissions Needed",
			detail: "Enable background helper",
			dotClass: "bg-[var(--signal-warn)]",
			textClass: "text-[var(--signal-warn)]",
			actionKind: "setup",
			actionLabel: "Enable",
			tooltip:
				"One-time setup: enable Prune's background helper with one password prompt.",
		};
	}

	if (activeJob) {
		return {
			kind: "active-job",
			label: formatJobKind(activeJob.kind),
			detail: `${activeJob.progressPct}% · View progress`,
			dotClass: "bg-[var(--accent-prune)]",
			textClass: "text-[var(--accent-prune)]",
			actionKind: "jobs",
			actionLabel: "Tasks",
			tooltip: `${formatJobKind(activeJob.kind)} is running (${activeJob.progressPct}%). Click to view task output.`,
		};
	}

	if (trashSummary.pendingCount > 0) {
		const unitLabel = trashSummary.pendingCount === 1 ? "item" : "items";
		const formattedSize = formatBytes(trashSummary.totalBytes);
		return {
			kind: "trash",
			label: "Staging Trash",
			detail: `${formattedSize} · ${trashSummary.pendingCount} ${unitLabel}`,
			dotClass: "bg-[var(--accent-prune)]",
			textClass: "text-[var(--ink-primary)]",
			actionKind: "trash",
			actionLabel: "Review",
			tooltip: `Items in Prune's staging trash can be restored or purged to reclaim ${formattedSize}.`,
		};
	}

	if (!networkOnline) {
		return {
			kind: "offline",
			label: "Offline",
			detail: "Update checks paused",
			dotClass: "bg-[var(--signal-warn)]",
			textClass: "text-[var(--signal-warn)]",
			actionKind: "none",
			actionLabel: null,
			tooltip:
				"No internet connection detected. Local disk analysis and cleanup still work.",
		};
	}

	return {
		kind: "scan",
		label: "Smart Scan",
		detail: "Check reclaimable space",
		dotClass: null,
		textClass: "text-[var(--ink-primary)]",
		actionKind: "scan",
		actionLabel: "Run",
		tooltip: "Scan for junk caches, orphans, and updates from any view.",
	};
}

function resolveStorage(
	storage?: Pick<Storage, "getItem" | "setItem"> | null,
): Pick<Storage, "getItem" | "setItem"> | null {
	if (storage !== undefined) return storage;
	if (typeof window === "undefined") return null;
	try {
		return window.localStorage;
	} catch {
		return null;
	}
}

/**
 * Reads persisted manual sidebar collapse preference safely from storage.
 */
export function readStoredCollapsed(
	storage?: Pick<Storage, "getItem"> | null,
): boolean {
	const target = storage !== undefined ? storage : resolveStorage(undefined);
	if (!target) return false;
	try {
		return target.getItem(SIDEBAR_STORAGE_KEY) === "true";
	} catch {
		return false;
	}
}

/**
 * Persists manual sidebar collapse preference safely to storage.
 */
export function writeStoredCollapsed(
	collapsed: boolean,
	storage?: Pick<Storage, "setItem"> | null,
): boolean {
	const target = storage !== undefined ? storage : resolveStorage(undefined);
	if (!target) return false;
	try {
		target.setItem(SIDEBAR_STORAGE_KEY, String(collapsed));
		return true;
	} catch {
		return false;
	}
}

export interface SidebarNavProps {
	activeTab: NavTabId;
	onSelectTab: (tab: NavTabId) => void;
	capabilities: SystemCapabilities | null;
	privilegeStatus: PrivilegeStatusDto | null;
	trashSummary: { pendingCount: number; totalBytes: number };
	networkOnline: boolean;
	activeJob?: JobRecord | null;
	onOpenCommandPalette: () => void;
	onOpenHelperSetup: () => void;
	onLockPrivilege: () => void;
	onOpenJobDrawer: () => void;
	onRunSmartScan: () => void;
}

/**
 * Renders the collapsible left navigation rail, command-palette trigger, and status footer.
 * @component
 * @param props - Active tab, navigation callback, system capabilities, privilege state, and footer action handlers.
 * @returns The rendered sidebar navigation rail.
 */
export function SidebarNav({
	activeTab,
	onSelectTab,
	capabilities,
	privilegeStatus,
	trashSummary,
	networkOnline,
	activeJob = null,
	onOpenCommandPalette,
	onOpenHelperSetup,
	onLockPrivilege,
	onOpenJobDrawer,
	onRunSmartScan,
}: SidebarNavProps) {
	const { openContextMenu } = useContextMenu();
	const panelDurationSec = useTokenDurationSec("--duration-panel", 0.22);
	const reducedMotion = useReducedMotionPreference();

	const [manualCollapsed, setManualCollapsed] = useState<boolean>(() =>
		readStoredCollapsed(),
	);
	const [viewportWidth, setViewportWidth] = useState<number>(() =>
		typeof window === "undefined"
			? SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX
			: window.innerWidth,
	);
	const navButtonRefs = useRef<Partial<Record<NavTabId, HTMLButtonElement>>>(
		{},
	);

	useEffect(() => {
		if (typeof window === "undefined") return;
		const syncWidth = () => setViewportWidth(window.innerWidth);
		syncWidth();
		window.addEventListener("resize", syncWidth);
		return () => window.removeEventListener("resize", syncWidth);
	}, []);

	const {
		isNarrowViewport,
		isCollapsed,
		tooltip: collapseTooltip,
	} = getCollapseControlMeta(manualCollapsed, viewportWidth);

	const toggleManualCollapsed = () => {
		if (isNarrowViewport) return;
		setManualCollapsed((prev) => {
			const next = !prev;
			writeStoredCollapsed(next);
			return next;
		});
	};

	const handleNavKeyDown = (
		e: KeyboardEvent<HTMLButtonElement>,
		currentId: NavTabId,
	) => {
		let targetIndex: number | null = null;
		const currentIndex = ALL_NAV_ITEMS.findIndex(
			(item) => item.id === currentId,
		);
		if (currentIndex === -1) return;

		if (e.key === "ArrowDown") {
			targetIndex = (currentIndex + 1) % ALL_NAV_ITEMS.length;
		} else if (e.key === "ArrowUp") {
			targetIndex =
				(currentIndex - 1 + ALL_NAV_ITEMS.length) % ALL_NAV_ITEMS.length;
		} else if (e.key === "Home") {
			targetIndex = 0;
		} else if (e.key === "End") {
			targetIndex = ALL_NAV_ITEMS.length - 1;
		}

		if (targetIndex !== null) {
			e.preventDefault();
			const targetItem = ALL_NAV_ITEMS[targetIndex];
			if (targetItem) {
				navButtonRefs.current[targetItem.id]?.focus();
			}
		}
	};

	const footerMeta = getSidebarFooterMeta({
		privilegeStatus,
		capabilities,
		trashSummary,
		networkOnline,
		activeJob,
	});

	const handleFooterAction = () => {
		switch (footerMeta.actionKind) {
			case "lock":
				onLockPrivilege();
				break;
			case "setup":
				onOpenHelperSetup();
				break;
			case "jobs":
				onOpenJobDrawer();
				break;
			case "trash":
				onSelectTab("trash-history");
				break;
			case "scan":
				onRunSmartScan();
				break;
			case "none":
				break;
		}
	};

	const renderNavButton = (item: NavItem) => {
		const active = activeTab === item.id;
		const Icon = item.icon;
		const button = (
			<motion.button
				key={item.id}
				ref={(el) => {
					if (el) {
						navButtonRefs.current[item.id] = el;
					} else {
						delete navButtonRefs.current[item.id];
					}
				}}
				type="button"
				onClick={() => onSelectTab(item.id)}
				onKeyDown={(e) => handleNavKeyDown(e, item.id)}
				onContextMenu={(e) =>
					openContextMenu(
						e,
						[
							{
								id: `nav-open-${item.id}`,
								label: `Open ${item.label}`,
								icon: <Icon className="h-3.5 w-3.5" />,
								checked: active,
								onSelect: () => onSelectTab(item.id),
							},
							{
								id: "nav-search",
								label: "Quick Search & Actions",
								icon: <Search className="h-3.5 w-3.5" />,
								shortcut: "Ctrl+K",
								onSelect: onOpenCommandPalette,
							},
						],
						{ ariaLabel: `${item.label} navigation menu` },
					)
				}
				whileTap={reducedMotion ? undefined : { scale: 0.985 }}
				transition={{ duration: 0.1 }}
				aria-current={active ? "page" : undefined}
				aria-label={item.label}
				className={cn(
					"prune-row group relative flex w-full items-center justify-start overflow-hidden rounded-lg px-4 text-left text-xs transition-colors motion-reduce:transition-none cursor-pointer",
					active
						? "font-semibold text-[var(--accent-prune)]"
						: "font-medium text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]",
				)}
			>
				{active && (
					<motion.div
						layoutId="prune-nav-active"
						transition={SPRING_TRANSITION}
						className="absolute inset-0 rounded-lg bg-[var(--accent-prune-soft)]"
					/>
				)}
				<Icon
					strokeWidth={active ? 2.2 : 1.5}
					className={cn(
						"relative z-10 h-4 w-4 shrink-0 transition-transform duration-150 motion-reduce:transition-none",
						active
							? "text-[var(--accent-prune)]"
							: !reducedMotion && "group-hover:scale-[1.04]",
					)}
				/>
				<AnimatePresence initial={false}>
					{!isCollapsed && (
						<motion.span
							key="label"
							initial={reducedMotion ? false : { opacity: 0 }}
							animate={{ opacity: 1 }}
							exit={{ opacity: 0 }}
							transition={{
								duration: reducedMotion ? 0 : Math.min(0.14, panelDurationSec),
							}}
							className="relative z-10 ml-2.5 truncate whitespace-nowrap"
						>
							{item.label}
						</motion.span>
					)}
				</AnimatePresence>
			</motion.button>
		);

		if (isCollapsed) {
			return (
				<Tooltip key={item.id}>
					<TooltipTrigger asChild>{button}</TooltipTrigger>
					<TooltipContent side="right" sideOffset={10}>
						{item.title}
					</TooltipContent>
				</Tooltip>
			);
		}

		return button;
	};

	const footerStatusIcon = (() => {
		switch (footerMeta.kind) {
			case "commit-guarded":
				return <Lock className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />;
			case "in-use":
			case "unlocked":
				return <Unlock className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />;
			case "setup":
				return <ShieldAlert className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />;
			case "active-job":
				return <Activity className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />;
			case "trash":
				return <Trash2 className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />;
			case "offline":
				return <WifiOff className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />;
			case "scan":
				return <ScanSearch className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />;
		}
	})();

	return (
		<motion.aside
			initial={false}
			animate={{ width: isCollapsed ? 64 : 220 }}
			transition={{
				duration: panelDurationSec,
				ease: [0.2, 0.8, 0.2, 1],
			}}
			aria-label="Primary navigation"
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						{
							id: "sidebar-toggle-collapse",
							label: isCollapsed ? "Expand Sidebar" : "Collapse Sidebar",
							icon: isCollapsed ? (
								<PanelLeftOpen className="h-3.5 w-3.5" />
							) : (
								<PanelLeftClose className="h-3.5 w-3.5" />
							),
							disabled: isNarrowViewport,
							onSelect: toggleManualCollapsed,
						},
						{
							id: "sidebar-search",
							label: "Quick Search & Actions",
							icon: <Search className="h-3.5 w-3.5" />,
							shortcut: "Ctrl+K",
							onSelect: onOpenCommandPalette,
						},
					],
					{
						ariaLabel: "Sidebar menu",
					},
				)
			}
			className="flex shrink-0 flex-col overflow-hidden border-r border-[var(--border-subtle)] bg-[var(--surface-panel)] select-none"
		>
			{/* Top Quick-Search + Collapse Controls */}
			<div
				className={cn(
					"flex shrink-0 px-2 pt-2.5 pb-1",
					isCollapsed
						? "flex-col items-center gap-1.5"
						: "items-center gap-1.5",
				)}
			>
				{!isCollapsed && (
					<button
						type="button"
						onClick={onOpenCommandPalette}
						aria-label="Search views and actions"
						className="flex h-8 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-2.5 text-xs text-[var(--ink-muted)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
					>
						<Search className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />
						<span className="min-w-0 flex-1 truncate text-left">Search...</span>
						<Kbd className="shrink-0">Ctrl+K</Kbd>
					</button>
				)}

				<Tooltip>
					<TooltipTrigger asChild>
						<button
							type="button"
							onClick={toggleManualCollapsed}
							disabled={isNarrowViewport}
							aria-label={collapseTooltip}
							aria-expanded={!isCollapsed}
							className={cn(
								"flex h-8 shrink-0 items-center justify-center rounded-lg border border-transparent text-[var(--ink-muted)] transition-colors",
								isCollapsed ? "w-10" : "w-8",
								isNarrowViewport
									? "cursor-not-allowed opacity-45"
									: "cursor-pointer hover:border-[var(--border-subtle)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]",
							)}
						>
							{isCollapsed ? (
								<PanelLeftOpen className="h-3.5 w-3.5 stroke-[1.5]" />
							) : (
								<PanelLeftClose className="h-3.5 w-3.5 stroke-[1.5]" />
							)}
						</button>
					</TooltipTrigger>
					<TooltipContent
						side={isCollapsed ? "right" : "bottom"}
						sideOffset={8}
					>
						{collapseTooltip}
					</TooltipContent>
				</Tooltip>

				{isCollapsed && (
					<Tooltip>
						<TooltipTrigger asChild>
							<button
								type="button"
								onClick={onOpenCommandPalette}
								aria-label="Quick Search & Actions (Ctrl+K)"
								className="flex h-8 w-10 cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] text-[var(--ink-muted)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
							>
								<Search className="h-3.5 w-3.5 stroke-[1.5]" />
							</button>
						</TooltipTrigger>
						<TooltipContent
							side="right"
							sideOffset={10}
							className="flex items-center gap-2"
						>
							<span>Quick Search &amp; Actions</span>
							<Kbd>Ctrl+K</Kbd>
						</TooltipContent>
					</Tooltip>
				)}
			</div>

			{/* Navigation Items */}
			<nav className="flex-1 space-y-1 overflow-y-auto px-2 py-1.5">
				{PRIMARY_NAV.map(renderNavButton)}
				<div
					aria-hidden="true"
					className="my-2 border-t border-[var(--border-subtle)]"
				/>
				{SECONDARY_NAV.map(renderNavButton)}
			</nav>

			{/* Bottom Adaptive Status & Quick-Action Slot */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: sidebar status footer exposes contextual status action */}
			<div
				onContextMenu={(e) => {
					if (footerMeta.actionKind === "none" || !footerMeta.actionLabel) {
						return;
					}
					openContextMenu(
						e,
						[
							{
								id: "sidebar-footer-action",
								label: `${footerMeta.actionLabel} — ${footerMeta.label}`,
								icon: footerStatusIcon,
								tone: "accent",
								onSelect: handleFooterAction,
							},
						],
						{ ariaLabel: "Status slot actions" },
					);
				}}
				className="shrink-0 border-t border-[var(--border-subtle)] p-2"
			>
				{isCollapsed ? (
					<Tooltip>
						<TooltipTrigger asChild>
							{footerMeta.actionKind !== "none" ? (
								<button
									type="button"
									onClick={handleFooterAction}
									aria-label={`${footerMeta.label} — ${footerMeta.detail}`}
									className="relative mx-auto flex h-9 w-10 cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] text-[var(--ink-muted)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
								>
									{footerStatusIcon}
									{footerMeta.dotClass && (
										<span
											aria-hidden="true"
											className={cn(
												"absolute right-1.5 top-1.5 h-2 w-2 rounded-full",
												footerMeta.dotClass,
											)}
										/>
									)}
								</button>
							) : (
								<output
									aria-label={`${footerMeta.label} — ${footerMeta.detail}`}
									className="relative mx-auto flex h-9 w-10 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] text-[var(--ink-muted)]"
								>
									{footerStatusIcon}
									{footerMeta.dotClass && (
										<span
											aria-hidden="true"
											className={cn(
												"absolute right-1.5 top-1.5 h-2 w-2 rounded-full",
												footerMeta.dotClass,
											)}
										/>
									)}
								</output>
							)}
						</TooltipTrigger>
						<TooltipContent side="right" sideOffset={10}>
							<div className="space-y-1">
								<div className={cn("font-medium", footerMeta.textClass)}>
									{footerMeta.label}
								</div>
								<div className="text-xs text-[var(--ink-primary)] tabular">
									{footerMeta.detail}
								</div>
								<div className="text-xs text-[var(--ink-muted)]">
									{footerMeta.tooltip}
								</div>
							</div>
						</TooltipContent>
					</Tooltip>
				) : (
					<Tooltip>
						<TooltipTrigger asChild>
							{footerMeta.actionKind !== "none" ? (
								<button
									type="button"
									onClick={handleFooterAction}
									className="group flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-2.5 py-2 text-left text-xs transition-colors hover:border-[var(--border-default)] hover:bg-[var(--surface-hover)]"
								>
									<span className="flex min-w-0 items-center gap-2">
										<span
											className={cn(
												"relative flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-panel)] text-[var(--ink-muted)] transition-colors group-hover:text-[var(--ink-primary)]",
												footerMeta.textClass,
											)}
										>
											{footerStatusIcon}
											{footerMeta.dotClass && (
												<span
													aria-hidden="true"
													className={cn(
														"absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--surface-panel)]",
														footerMeta.dotClass,
													)}
												/>
											)}
										</span>
										<span className="min-w-0">
											<span
												className={cn(
													"block truncate font-medium",
													footerMeta.textClass,
												)}
											>
												{footerMeta.label}
											</span>
											<span className="block truncate text-[11px] text-[var(--ink-muted)] tabular">
												{footerMeta.detail}
											</span>
										</span>
									</span>
									{footerMeta.actionLabel && (
										<span className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--ink-muted)] transition-colors group-hover:text-[var(--ink-primary)]">
											{footerMeta.actionLabel}
										</span>
									)}
								</button>
							) : (
								<output className="flex w-full items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-2.5 py-2 text-left text-xs">
									<span
										className={cn(
											"relative flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[var(--surface-panel)]",
											footerMeta.textClass,
										)}
									>
										{footerStatusIcon}
										{footerMeta.dotClass && (
											<span
												aria-hidden="true"
												className={cn(
													"absolute -right-0.5 -top-0.5 h-2 w-2 rounded-full ring-2 ring-[var(--surface-panel)]",
													footerMeta.dotClass,
												)}
											/>
										)}
									</span>
									<span className="min-w-0 flex-1">
										<span
											className={cn(
												"block truncate font-medium",
												footerMeta.textClass,
											)}
										>
											{footerMeta.label}
										</span>
										<span className="block truncate text-[11px] text-[var(--ink-muted)] tabular">
											{footerMeta.detail}
										</span>
									</span>
								</output>
							)}
						</TooltipTrigger>
						<TooltipContent side="right" sideOffset={10}>
							{footerMeta.tooltip}
						</TooltipContent>
					</Tooltip>
				)}
			</div>
		</motion.aside>
	);
}
