import {
	Lock,
	PanelLeftClose,
	PanelLeftOpen,
	Search,
	ShieldAlert,
	Unlock,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";
import type {
	PrivilegeStatusDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import type { NavTabId } from "./AppContext";
import { cn } from "./format";
import {
	ALL_NAV_ITEMS,
	type NavItem,
	PRIMARY_NAV,
	SECONDARY_NAV,
} from "./nav-items";
import {
	SPRING_TRANSITION,
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	useReducedMotionPreference,
	useTokenDurationSec,
} from "./primitives";

export const SIDEBAR_STORAGE_KEY = "prune.ui.sidebarCollapsed";
export const SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX = 1080;

export interface PrivilegeCardMeta {
	label: string;
	dotClass: string;
	textClass: string;
	actionKind: "lock" | "setup" | "none";
	actionLabel: "Lock" | "Enable" | null;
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
 */
export function canToggleSidebarCollapse(viewportWidth: number): boolean {
	return viewportWidth >= SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX;
}

/**
 * Resolves whether the navigation rail should render in collapsed icon-rail mode.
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
 * Derives display metadata and action affordance for the sidebar privilege footer card.
 */
export function getPrivilegeCardMeta(
	privilegeStatus: PrivilegeStatusDto | null,
	capabilities: SystemCapabilities | null,
): PrivilegeCardMeta {
	const state = privilegeStatus?.state ?? "unavailable";
	const commitGuarded = Boolean(privilegeStatus?.commitGuardedActive);
	const inUse = Boolean(privilegeStatus?.inUse);
	const isImmutable = Boolean(capabilities?.isImmutableOs);

	if (commitGuarded) {
		return {
			label: "Update In Progress",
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
			label: "Admin Task Running",
			dotClass: "bg-[var(--accent-prune)]",
			textClass: "text-[var(--accent-prune)]",
			actionKind: "none",
			actionLabel: null,
			tooltip:
				"An admin task is running; access will lock automatically when it finishes.",
		};
	}

	if (state === "unlocked") {
		return {
			label: "Admin Unlocked",
			dotClass: "bg-[var(--signal-ok)]",
			textClass: "text-[var(--signal-ok)]",
			actionKind: "lock",
			actionLabel: "Lock",
			tooltip: "Admin access is temporarily unlocked. Click to lock it now.",
		};
	}

	if (state === "locked") {
		return {
			label: "Admin Locked",
			dotClass: "bg-[var(--ink-subtle)]",
			textClass: "text-[var(--ink-muted)]",
			actionKind: "none",
			actionLabel: null,
			tooltip:
				"Admin access is locked. You will only be asked for a password when needed.",
		};
	}

	if (isImmutable) {
		return {
			label: "Read-Only System",
			dotClass: "bg-[var(--signal-info)]",
			textClass: "text-[var(--signal-info)]",
			actionKind: "none",
			actionLabel: null,
			tooltip:
				"Read-only OS: install Prune as a system package to enable admin maintenance.",
		};
	}

	return {
		label: "Setup Needed",
		dotClass: "bg-[var(--signal-warn)]",
		textClass: "text-[var(--signal-warn)]",
		actionKind: "setup",
		actionLabel: "Enable",
		tooltip:
			"One-time setup: click to install Prune's background helper (/usr/lib/prune/) with one password prompt.",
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
	onOpenCommandPalette: () => void;
	onOpenHelperSetup: () => void;
	onLockPrivilege: () => void;
}

export function SidebarNav({
	activeTab,
	onSelectTab,
	capabilities,
	privilegeStatus,
	onOpenCommandPalette,
	onOpenHelperSetup,
	onLockPrivilege,
}: SidebarNavProps) {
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

	const privMeta = getPrivilegeCardMeta(privilegeStatus, capabilities);
	const distroLabel = capabilities?.distroName ?? "Detecting system...";
	const pmLabel =
		capabilities?.packageManagers.join(", ") || "Detecting software...";

	const handlePrivilegeAction = () => {
		if (privMeta.actionKind === "lock") {
			onLockPrivilege();
		} else if (privMeta.actionKind === "setup") {
			onOpenHelperSetup();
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

	const footerStatusIcon =
		privMeta.actionKind === "setup" ? (
			<ShieldAlert className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />
		) : privilegeStatus?.state === "unlocked" ? (
			<Unlock className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />
		) : (
			<Lock className="h-3.5 w-3.5 shrink-0 stroke-[1.5]" />
		);

	return (
		<motion.aside
			initial={false}
			animate={{ width: isCollapsed ? 64 : 220 }}
			transition={{
				duration: panelDurationSec,
				ease: [0.2, 0.8, 0.2, 1],
			}}
			aria-label="Primary navigation"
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
						<kbd className="shrink-0 rounded border border-[var(--border-default)] bg-[var(--surface-panel)] px-1 py-0.5 font-mono text-[10px] leading-none text-[var(--ink-subtle)]">
							Ctrl+K
						</kbd>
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
						<TooltipContent side="right" sideOffset={10}>
							Quick Search &amp; Actions (Ctrl+K)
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

			{/* Bottom System & Privilege Status Card */}
			<div className="shrink-0 border-t border-[var(--border-subtle)] p-2">
				{isCollapsed ? (
					<Tooltip>
						<TooltipTrigger asChild>
							{privMeta.actionKind !== "none" ? (
								<button
									type="button"
									onClick={handlePrivilegeAction}
									aria-label={`${distroLabel} — ${privMeta.label}`}
									className="relative mx-auto flex h-9 w-10 cursor-pointer items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] text-[var(--ink-muted)] transition-colors hover:border-[var(--border-default)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]"
								>
									{footerStatusIcon}
									<span
										aria-hidden="true"
										className={cn(
											"absolute right-1.5 top-1.5 h-2 w-2 rounded-full",
											privMeta.dotClass,
										)}
									/>
								</button>
							) : (
								<output
									aria-label={`${distroLabel} — ${privMeta.label}`}
									className="relative mx-auto flex h-9 w-10 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] text-[var(--ink-muted)]"
								>
									{footerStatusIcon}
									<span
										aria-hidden="true"
										className={cn(
											"absolute right-1.5 top-1.5 h-2 w-2 rounded-full",
											privMeta.dotClass,
										)}
									/>
								</output>
							)}
						</TooltipTrigger>
						<TooltipContent side="right" sideOffset={10}>
							<div className="space-y-1">
								<div className="font-medium text-[var(--ink-primary)]">
									{distroLabel}
								</div>
								<div className="font-mono text-xs text-[var(--ink-muted)]">
									{pmLabel}
								</div>
								<div className={cn("font-medium", privMeta.textClass)}>
									{privMeta.label}
								</div>
								<div className="text-xs text-[var(--ink-muted)]">
									{privMeta.tooltip}
								</div>
							</div>
						</TooltipContent>
					</Tooltip>
				) : (
					<div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-2.5 text-xs">
						<div className="truncate font-medium text-[var(--ink-primary)]">
							{distroLabel}
						</div>
						<div className="mt-0.5 truncate font-mono text-xs text-[var(--ink-muted)]">
							{pmLabel}
						</div>
						<div className="mt-2 border-t border-[var(--border-subtle)] pt-1.5">
							<Tooltip>
								<TooltipTrigger asChild>
									{privMeta.actionKind !== "none" ? (
										<button
											type="button"
											onClick={handlePrivilegeAction}
											className="flex w-full cursor-pointer items-center justify-between gap-2 rounded px-1 py-0.5 text-left transition-colors hover:bg-[var(--surface-hover)]"
										>
											<span className="inline-flex min-w-0 items-center gap-1.5">
												<span
													aria-hidden="true"
													className={cn(
														"h-2 w-2 shrink-0 rounded-full",
														privMeta.dotClass,
													)}
												/>
												<span
													className={cn(
														"truncate font-medium",
														privMeta.textClass,
													)}
												>
													{privMeta.label}
												</span>
											</span>
											<span className="shrink-0 text-xs text-[var(--ink-muted)]">
												{privMeta.actionLabel}
											</span>
										</button>
									) : (
										<div className="flex items-center gap-1.5 px-1 py-0.5">
											<span
												aria-hidden="true"
												className={cn(
													"h-2 w-2 shrink-0 rounded-full",
													privMeta.dotClass,
												)}
											/>
											<span
												className={cn(
													"truncate font-medium",
													privMeta.textClass,
												)}
											>
												{privMeta.label}
											</span>
										</div>
									)}
								</TooltipTrigger>
								<TooltipContent side="right" sideOffset={10}>
									{privMeta.tooltip}
								</TooltipContent>
							</Tooltip>
						</div>
					</div>
				)}
			</div>
		</motion.aside>
	);
}
