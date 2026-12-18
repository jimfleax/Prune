/**
 * @file ContextMenu.tsx
 * @description Global and contextual right-click menu system with provider, hook, and default workspace menu builder.
 * @architecture Coordinates pointer-triggered menus via `ContextMenuProvider` and `useContextMenu`, delegating entry sanitization to `./context-menu-utils`.
 * @agent_note Global outside-click menus are suppressed when `canNavigate` is false; selection-copy entries are automatically prepended unless `omitSelectionCopy` is set.
 */

import {
	Copy,
	Info,
	Lock,
	RefreshCw,
	RotateCw,
	Search,
	ShieldAlert,
} from "lucide-react";
import {
	createContext,
	type MouseEvent as ReactMouseEvent,
	type ReactNode,
	useCallback,
	useContext,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	ContextMenu as ShadcnContextMenu,
	ContextMenuCheckboxItem as ShadcnContextMenuCheckboxItem,
	ContextMenuContent as ShadcnContextMenuContent,
	ContextMenuItem as ShadcnContextMenuItem,
	ContextMenuLabel as ShadcnContextMenuLabel,
	ContextMenuSeparator as ShadcnContextMenuSeparator,
	ContextMenuShortcut as ShadcnContextMenuShortcut,
	ContextMenuTrigger as ShadcnContextMenuTrigger,
} from "@/components/ui/context-menu";
import type { NavTabId } from "./AppContext";
import {
	CONTEXT_MENU_DEFAULT_WIDTH_PX,
	CONTEXT_MENU_MAX_HEIGHT_PX,
	type ContextMenuEntry,
	sanitizeContextMenuEntries,
} from "./context-menu-utils";
import { cn } from "./format";
import { ALL_NAV_ITEMS } from "./nav-items";

export type { ContextMenuEntry };

export interface OpenContextMenuOptions {
	ariaLabel?: string;
	width?: number;
	maxHeight?: number;
	includeGlobal?: boolean;
	appendEntries?: ContextMenuEntry[];
	omitSelectionCopy?: boolean;
}

export interface GlobalContextMenuInput {
	canNavigate: boolean;
	activeTab: NavTabId;
	onNavigate: (tab: NavTabId) => void;
	onOpenCommandPalette: () => void;
	onRunSmartScan: () => void;
	inspectorOpen: boolean;
	onToggleInspector: () => void;
	jobDrawerOpen: boolean;
	onToggleJobDrawer: () => void;
	canInstallHelper: boolean;
	needsHelperSetup: boolean;
	onOpenHelperSetup: () => void;
	canLockPrivilege: boolean;
	onLockPrivilege: () => void;
	onRefreshData: () => void;
	onReloadWindow: () => void;
	isMaximized: boolean;
	onMinimize: () => void;
	onToggleMaximize: () => void;
	onOpenAbout: () => void;
	onCloseWindow: () => void;
}

/**
 * Builds the default global outside context menu entries (Navigation, Quick Actions,
 * Reload/Refresh, and Window controls).
 * @param input - Current shell state and action callbacks used to populate menu items.
 * @returns Raw list of context menu entries prior to sanitization.
 */
export function buildGlobalContextMenuEntries(
	input: GlobalContextMenuInput,
): ContextMenuEntry[] {
	const entries: ContextMenuEntry[] = [];

	if (input.canNavigate) {
		for (const item of ALL_NAV_ITEMS) {
			const Icon = item.icon;
			const isActive = input.activeTab === item.id;
			entries.push({
				id: `global-nav-${item.id}`,
				label: item.label,
				icon: <Icon className="h-3.5 w-3.5" />,
				checked: isActive,
				onSelect: () => input.onNavigate(item.id),
			});
		}

		entries.push(
			{ type: "separator", id: "global-sep-actions" },
			{
				id: "global-command-palette",
				label: "Quick Search & Actions",
				icon: <Search className="h-3.5 w-3.5" />,
				shortcut: "Ctrl+K",
				onSelect: input.onOpenCommandPalette,
			},
		);

		if (input.canInstallHelper && input.needsHelperSetup) {
			entries.push({
				id: "global-helper-setup",
				label: "Set Up / Update Admin Helper",
				icon: <ShieldAlert className="h-3.5 w-3.5" />,
				onSelect: input.onOpenHelperSetup,
			});
		}

		if (input.canLockPrivilege) {
			entries.push({
				id: "global-lock-privilege",
				label: "Lock Admin Access",
				icon: <Lock className="h-3.5 w-3.5" />,
				onSelect: input.onLockPrivilege,
			});
		}
	}

	entries.push(
		{ type: "separator", id: "global-sep-window" },
		{
			id: "global-refresh-data",
			label: "Refresh Data",
			icon: <RefreshCw className="h-3.5 w-3.5" />,
			onSelect: input.onRefreshData,
		},
		{
			id: "global-reload-window",
			label: "Reload Window",
			icon: <RotateCw className="h-3.5 w-3.5" />,
			shortcut: "Ctrl+R",
			onSelect: input.onReloadWindow,
		},
		{ type: "separator", id: "global-sep-about" },
		{
			id: "global-about",
			label: "About Prune",
			icon: <Info className="h-3.5 w-3.5" />,
			onSelect: input.onOpenAbout,
		},
	);

	return entries;
}

export interface ContextMenuController {
	openContextMenu: (
		event: ReactMouseEvent<HTMLElement | SVGElement> | MouseEvent,
		entries: readonly ContextMenuEntry[],
		options?: OpenContextMenuOptions,
	) => void;
	openGlobalContextMenu: (
		event: ReactMouseEvent<HTMLElement | SVGElement> | MouseEvent,
	) => void;
	closeContextMenu: () => void;
	isOpen: boolean;
}

const ContextMenuContext = createContext<ContextMenuController | null>(null);

/**
 * Accesses the active context menu controller for opening or closing contextual menus.
 * @hook
 * @returns The {@link ContextMenuController} from context.
 * @throws {Error} When called outside {@link ContextMenuProvider}.
 */
export function useContextMenu(): ContextMenuController {
	const ctx = useContext(ContextMenuContext);
	if (!ctx) {
		throw new Error("useContextMenu must be used inside ContextMenuProvider");
	}
	return ctx;
}

interface ActiveMenuDescriptor {
	width: number;
	maxHeight: number;
	entries: ContextMenuEntry[];
	ariaLabel: string;
}

function copyTextToClipboard(text: string): void {
	if (!text) return;
	if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
		void navigator.clipboard.writeText(text).catch(() => {
			// Ignore clipboard failures in restricted views.
		});
	}
}

function getSelectedTextSnapshot(): string {
	if (typeof window === "undefined") return "";
	return window.getSelection()?.toString().trim() ?? "";
}

function buildInputEntries(
	target: HTMLInputElement | HTMLTextAreaElement,
): ContextMenuEntry[] {
	const selectedInInput =
		target.selectionStart !== null &&
		target.selectionEnd !== null &&
		target.selectionEnd > target.selectionStart
			? target.value.slice(target.selectionStart, target.selectionEnd)
			: "";
	return [
		...(selectedInInput
			? [
					{
						id: "__input-copy",
						label: "Copy",
						icon: <Copy className="h-3.5 w-3.5" />,
						shortcut: "Ctrl+C",
						onSelect: () => copyTextToClipboard(selectedInInput),
					} satisfies ContextMenuEntry,
				]
			: []),
		{
			id: "__input-select-all",
			label: "Select All",
			shortcut: "Ctrl+A",
			disabled: target.value.length === 0,
			onSelect: () => {
				target.focus();
				target.select();
			},
		},
	];
}

function toNativeEvent(
	event: ReactMouseEvent<HTMLElement | SVGElement> | MouseEvent,
): MouseEvent {
	return "nativeEvent" in event ? event.nativeEvent : event;
}

/**
 * Provides global right-click context menu handling and renders the active menu portal.
 * @component
 * @param props - Children and global menu configuration props.
 * @returns The context provider wrapping application children.
 */
export function ContextMenuProvider({
	children,
	getGlobalEntries,
}: {
	children: ReactNode;
	getGlobalEntries?: () => ContextMenuEntry[];
}) {
	const [open, setOpen] = useState(false);
	const [menu, setMenu] = useState<ActiveMenuDescriptor | null>(null);

	const triggerRef = useRef<HTMLDivElement | null>(null);
	const claimedEventRef = useRef<MouseEvent | null>(null);
	const syntheticForwardRef = useRef(false);

	const closeContextMenu = useCallback(() => {
		setOpen(false);
	}, []);

	const composeEntries = useCallback(
		(
			rawEntries: readonly ContextMenuEntry[],
			options?: OpenContextMenuOptions,
		): ContextMenuEntry[] => {
			const composed: ContextMenuEntry[] = [];
			const selectedText = options?.omitSelectionCopy
				? ""
				: getSelectedTextSnapshot();

			if (selectedText) {
				composed.push(
					{
						id: "__ctx-copy-selection",
						label: "Copy Selected Text",
						icon: <Copy className="h-3.5 w-3.5" />,
						onSelect: () => copyTextToClipboard(selectedText),
					},
					{ type: "separator", id: "__ctx-copy-selection-sep" },
				);
			}

			composed.push(...rawEntries);

			if (options?.appendEntries && options.appendEntries.length > 0) {
				composed.push(
					{ type: "separator", id: "__ctx-append-sep" },
					...options.appendEntries,
				);
			}

			if (options?.includeGlobal && getGlobalEntries) {
				const globalEntries = getGlobalEntries();
				if (globalEntries.length > 0) {
					composed.push(
						{ type: "separator", id: "__ctx-global-sep" },
						...globalEntries,
					);
				}
			}

			return sanitizeContextMenuEntries(composed);
		},
		[getGlobalEntries],
	);

	const forwardToRadixTrigger = useCallback(
		(clientX: number, clientY: number) => {
			const trigger = triggerRef.current;
			if (!trigger) return;
			syntheticForwardRef.current = true;
			trigger.dispatchEvent(
				new MouseEvent("contextmenu", {
					bubbles: true,
					cancelable: true,
					clientX,
					clientY,
				}),
			);
		},
		[],
	);

	const openContextMenu = useCallback(
		(
			event: ReactMouseEvent<HTMLElement | SVGElement> | MouseEvent,
			rawEntries: readonly ContextMenuEntry[],
			options?: OpenContextMenuOptions,
		) => {
			const nativeEv = toNativeEvent(event);
			if (claimedEventRef.current === nativeEv) {
				return;
			}
			claimedEventRef.current = nativeEv;

			const entries = composeEntries(rawEntries, options);
			if (entries.length === 0) {
				event.preventDefault();
				event.stopPropagation();
				setOpen(false);
				return;
			}

			setMenu({
				width: options?.width ?? CONTEXT_MENU_DEFAULT_WIDTH_PX,
				maxHeight: options?.maxHeight ?? CONTEXT_MENU_MAX_HEIGHT_PX,
				entries,
				ariaLabel: options?.ariaLabel ?? "Context menu",
			});

			const targetNode = event.target as Node | null;
			const insideTrigger = Boolean(
				triggerRef.current &&
					targetNode &&
					triggerRef.current.contains(targetNode),
			);

			if (!insideTrigger) {
				// Portal targets (modals, command palette) sit outside triggerRef:
				// forward coordinates to shadcn's ContextMenuTrigger cleanly.
				event.preventDefault();
				event.stopPropagation();
				forwardToRadixTrigger(event.clientX, event.clientY);
			}
			// Inside triggerRef, let the contextmenu event bubble straight to
			// ShadcnContextMenuTrigger so Radix sets virtual anchor coords & prevents default.
		},
		[composeEntries, forwardToRadixTrigger],
	);

	const openGlobalContextMenu = useCallback(
		(event: ReactMouseEvent<HTMLElement | SVGElement> | MouseEvent) => {
			const entries = getGlobalEntries ? getGlobalEntries() : [];
			openContextMenu(event, entries, {
				ariaLabel: "Workspace context menu",
			});
		},
		[getGlobalEntries, openContextMenu],
	);

	const handleRootTriggerContextMenu = useCallback(
		(event: ReactMouseEvent<HTMLDivElement>) => {
			if (syntheticForwardRef.current) {
				syntheticForwardRef.current = false;
				return;
			}
			if (claimedEventRef.current === event.nativeEvent) {
				return;
			}
			claimedEventRef.current = event.nativeEvent;

			const target = event.target;
			if (
				target instanceof HTMLInputElement ||
				target instanceof HTMLTextAreaElement
			) {
				const entries = composeEntries(buildInputEntries(target), {
					includeGlobal: true,
					omitSelectionCopy: true,
				});
				setMenu({
					width: CONTEXT_MENU_DEFAULT_WIDTH_PX,
					maxHeight: CONTEXT_MENU_MAX_HEIGHT_PX,
					entries,
					ariaLabel: "Text input menu",
				});
				return;
			}

			const entries = composeEntries(
				getGlobalEntries ? getGlobalEntries() : [],
			);
			setMenu({
				width: CONTEXT_MENU_DEFAULT_WIDTH_PX,
				maxHeight: CONTEXT_MENU_MAX_HEIGHT_PX,
				entries,
				ariaLabel: "Workspace context menu",
			});
		},
		[composeEntries, getGlobalEntries],
	);

	// Catch right-clicks on portals (ModalSheet, AboutModal, CommandPalette) that
	// live outside triggerRef and forward them to the shadcn ContextMenu root.
	useEffect(() => {
		const handleWindowContextMenu = (ev: MouseEvent) => {
			if (ev.defaultPrevented) return;
			if (claimedEventRef.current === ev) return;
			const targetNode = ev.target as Node | null;
			if (
				triggerRef.current &&
				targetNode &&
				triggerRef.current.contains(targetNode)
			) {
				return;
			}
			if (
				targetNode instanceof Element &&
				targetNode.closest("[data-radix-menu-content]")
			) {
				ev.preventDefault();
				return;
			}

			if (
				ev.target instanceof HTMLInputElement ||
				ev.target instanceof HTMLTextAreaElement
			) {
				openContextMenu(ev, buildInputEntries(ev.target), {
					ariaLabel: "Text input menu",
					includeGlobal: true,
					omitSelectionCopy: true,
				});
				return;
			}

			openGlobalContextMenu(ev);
		};

		window.addEventListener("contextmenu", handleWindowContextMenu);
		return () => {
			window.removeEventListener("contextmenu", handleWindowContextMenu);
		};
	}, [openContextMenu, openGlobalContextMenu]);

	const controller = useMemo<ContextMenuController>(
		() => ({
			openContextMenu,
			openGlobalContextMenu,
			closeContextMenu,
			isOpen: open,
		}),
		[openContextMenu, openGlobalContextMenu, closeContextMenu, open],
	);

	return (
		<ContextMenuContext.Provider value={controller}>
			<ShadcnContextMenu modal={false} open={open} onOpenChange={setOpen}>
				<ShadcnContextMenuTrigger asChild>
					{/* biome-ignore lint/a11y/noStaticElementInteractions: root shadcn ContextMenuTrigger host catches fallback workspace right-clicks */}
					<div
						ref={triggerRef}
						onContextMenu={handleRootTriggerContextMenu}
						className="h-screen w-screen overflow-hidden"
					>
						{children}
					</div>
				</ShadcnContextMenuTrigger>
				{menu && menu.entries.length > 0 && (
					<ShadcnContextMenuContent
						aria-label={menu.ariaLabel}
						maxHeightPx={menu.maxHeight}
						style={{ width: menu.width }}
						onCloseAutoFocus={(e) => e.preventDefault()}
					>
						{menu.entries.map((entry) => {
							if (entry.type === "separator") {
								return <ShadcnContextMenuSeparator key={entry.id} />;
							}
							if (entry.type === "label") {
								return (
									<ShadcnContextMenuLabel key={entry.id}>
										{entry.label}
									</ShadcnContextMenuLabel>
								);
							}

							const isDanger = entry.tone === "danger";
							const isAccent = entry.tone === "accent";

							if (entry.checked !== undefined) {
								return (
									<ShadcnContextMenuCheckboxItem
										key={entry.id}
										checked={entry.checked}
										disabled={entry.disabled}
										onSelect={entry.onSelect}
									>
										<span
											className={cn(
												"flex h-3.5 w-3.5 shrink-0 items-center justify-center",
												entry.checked
													? "text-[var(--accent-prune)]"
													: "text-[var(--ink-muted)]",
											)}
										>
											{entry.icon}
										</span>
										<span className="min-w-0 flex-1 truncate">
											{entry.label}
										</span>
										{entry.shortcut && (
											<ShadcnContextMenuShortcut>
												{entry.shortcut}
											</ShadcnContextMenuShortcut>
										)}
									</ShadcnContextMenuCheckboxItem>
								);
							}

							return (
								<ShadcnContextMenuItem
									key={entry.id}
									variant={
										isDanger ? "destructive" : isAccent ? "accent" : "default"
									}
									disabled={entry.disabled}
									onSelect={entry.onSelect}
								>
									<span
										className={cn(
											"flex h-3.5 w-3.5 shrink-0 items-center justify-center",
											isDanger
												? "text-[var(--signal-danger)]"
												: isAccent
													? "text-[var(--accent-prune)]"
													: "text-[var(--ink-muted)]",
										)}
									>
										{entry.icon}
									</span>
									<span className="min-w-0 flex-1 truncate">{entry.label}</span>
									{entry.shortcut && (
										<ShadcnContextMenuShortcut>
											{entry.shortcut}
										</ShadcnContextMenuShortcut>
									)}
								</ShadcnContextMenuItem>
							);
						})}
					</ShadcnContextMenuContent>
				)}
			</ShadcnContextMenu>
		</ContextMenuContext.Provider>
	);
}
