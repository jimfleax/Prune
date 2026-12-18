/**
 * @file TitleBar.tsx
 * @description Custom desktop window title bar with drag region, refresh/hard-reload button, inspector toggle, About trigger, and window controls.
 * @architecture Uses `rpc.request.getAppVersion()` and window control RPCs from `../rpc-client`, plus `useContextMenu` for right-click window actions.
 * @agent_note Short-press on the refresh button triggers `onRefreshData`; holding for `LONG_PRESS_MS` triggers a full `window.location.reload()`.
 */

import {
	Copy,
	Info,
	Minus,
	RefreshCw,
	RotateCw,
	Square,
	SquareTerminal,
	X,
} from "lucide-react";
import {
	type CSSProperties,
	useCallback,
	useEffect,
	useRef,
	useState,
} from "react";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { rpc } from "../rpc-client";
import { AboutModal } from "./AboutModal";
import { useContextMenu } from "./ContextMenu";
import { cn } from "./format";

const LONG_PRESS_MS = 600;
const MIN_SPIN_MS = 500;
const HARD_RELOAD_FALLBACK_MS = 2000;

const DRAG_STYLE = { "--electrobun-app-region": "drag" } as CSSProperties;
const NO_DRAG_STYLE = { "--electrobun-app-region": "no-drag" } as CSSProperties;

/** Props for the {@link TitleBar} component. */
export interface TitleBarProps {
	onRefreshData?: () => void | Promise<void>;
	capabilities: SystemCapabilities | null;
	isMaximized: boolean;
	onMaximizedChange: (maximized: boolean) => void;
	inspectorOpen: boolean;
	onToggleInspector: () => void;
	canToggleInspector?: boolean;
	onOpenAbout?: () => void;
}

/**
 * Renders the custom draggable window title bar and window management controls.
 * @component
 * @param props - Capabilities, window maximization state, inspector toggle, and refresh/about callbacks.
 * @returns The rendered title bar header.
 */
export function TitleBar({
	onRefreshData,
	capabilities,
	isMaximized,
	onMaximizedChange,
	inspectorOpen,
	onToggleInspector,
	canToggleInspector: _canToggleInspector = false,
	onOpenAbout,
}: TitleBarProps) {
	const { openContextMenu } = useContextMenu();
	const [appVersion, setAppVersion] = useState("");
	const [isAboutOpen, setIsAboutOpen] = useState(false);
	const [isReloading, setIsReloading] = useState(false);
	const [isHolding, setIsHolding] = useState(false);

	const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const longPressTriggeredRef = useRef(false);
	const isMountedRef = useRef(true);

	useEffect(() => {
		isMountedRef.current = true;

		void rpc.request.getAppVersion().then((res) => {
			if (res.ok && res.data.version && isMountedRef.current) {
				setAppVersion(`v${res.data.version}`);
			}
		});

		return () => {
			isMountedRef.current = false;
			if (reloadTimerRef.current) clearTimeout(reloadTimerRef.current);
			if (holdTimerRef.current) clearTimeout(holdTimerRef.current);
		};
	}, []);

	const clearHoldTimer = useCallback(() => {
		if (holdTimerRef.current) {
			clearTimeout(holdTimerRef.current);
			holdTimerRef.current = null;
		}
		setIsHolding(false);
	}, []);

	const handleHardReload = useCallback(() => {
		clearHoldTimer();
		if (isReloading) return;
		setIsReloading(true);
		reloadTimerRef.current = setTimeout(() => {
			if (isMountedRef.current) setIsReloading(false);
		}, HARD_RELOAD_FALLBACK_MS);
		window.location.reload();
	}, [clearHoldTimer, isReloading]);

	const handleSoftRefresh = useCallback(async () => {
		if (isReloading) return;
		setIsReloading(true);
		const minSpinPromise = new Promise<void>((resolve) => {
			reloadTimerRef.current = setTimeout(resolve, MIN_SPIN_MS);
		});
		try {
			await Promise.all([minSpinPromise, Promise.resolve(onRefreshData?.())]);
		} finally {
			if (isMountedRef.current) {
				setIsReloading(false);
			}
		}
	}, [isReloading, onRefreshData]);

	const handleReloadPointerDown = (
		e: React.PointerEvent<HTMLButtonElement>,
	) => {
		if (isReloading) return;
		if (e.pointerType === "mouse" && e.button !== 0) return;

		clearHoldTimer();
		longPressTriggeredRef.current = false;
		setIsHolding(true);

		holdTimerRef.current = setTimeout(() => {
			longPressTriggeredRef.current = true;
			handleHardReload();
		}, LONG_PRESS_MS);
	};

	const handleReloadClick = () => {
		if (longPressTriggeredRef.current) {
			longPressTriggeredRef.current = false;
			return;
		}
		void handleSoftRefresh();
	};

	const handleMinimize = () => {
		void rpc.request.windowMinimize();
	};

	const handleMaximize = () => {
		void rpc.request.windowToggleMaximize().then((res) => {
			if (res.ok && isMountedRef.current) {
				onMaximizedChange(res.data.maximized);
			}
		});
	};

	const handleClose = () => {
		void rpc.request.windowClose();
	};

	const openAbout = () => {
		if (onOpenAbout) {
			onOpenAbout();
		} else {
			setIsAboutOpen(true);
		}
	};

	const handleTitleBarContextMenu = (e: React.MouseEvent<HTMLElement>) => {
		openContextMenu(
			e,
			[
				{
					id: "titlebar-refresh",
					label: "Refresh Data",
					icon: <RefreshCw className="h-3.5 w-3.5" />,
					onSelect: () => {
						void handleSoftRefresh();
					},
				},
				{
					id: "titlebar-reload",
					label: "Reload Window",
					icon: <RotateCw className="h-3.5 w-3.5" />,
					shortcut: "Ctrl+R",
					onSelect: handleHardReload,
				},
				{ type: "separator", id: "titlebar-sep-1" },
				{
					id: "titlebar-minimize",
					label: "Minimize",
					icon: <Minus className="h-3.5 w-3.5" />,
					onSelect: handleMinimize,
				},
				{
					id: "titlebar-maximize",
					label: isMaximized ? "Restore Window" : "Maximize Window",
					icon: isMaximized ? (
						<Copy className="h-3.5 w-3.5 rotate-180 scale-90" />
					) : (
						<Square className="h-3.5 w-3.5" />
					),
					onSelect: handleMaximize,
				},
				{ type: "separator", id: "titlebar-sep-2" },
				{
					id: "titlebar-about",
					label: "About Prune",
					icon: <Info className="h-3.5 w-3.5" />,
					onSelect: openAbout,
				},
				{ type: "separator", id: "titlebar-sep-3" },
				{
					id: "titlebar-close",
					label: "Close Window",
					icon: <X className="h-3.5 w-3.5" />,
					tone: "danger",
					onSelect: handleClose,
				},
			],
			{ ariaLabel: "Window menu", width: 216 },
		);
	};

	return (
		<>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: Custom window title bar exposes native-style context menu */}
			<header
				onContextMenu={handleTitleBarContextMenu}
				className="electrobun-webkit-app-region-drag z-[var(--z-topbar)] flex h-9 w-full shrink-0 select-none items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-3 text-xs text-[var(--ink-muted)]"
				style={DRAG_STYLE}
			>
				{/* Brand & App Title */}
				<div className="flex items-center gap-2">
					<img
						src="/icons/icon-32.png"
						srcSet="/icons/icon-32.png 1x, /icons/icon-64.png 2x"
						alt="Prune"
						className="h-4 w-4 object-contain"
					/>
					<span className="text-[13px] font-semibold tracking-tight text-[var(--ink-primary)]">
						Prune
					</span>
				</div>

				{/* Draggable spacer */}
				{/* biome-ignore lint/a11y/noStaticElementInteractions: Window title bar drag area toggles maximize on double-click */}
				<div className="h-full flex-1" onDoubleClick={handleMaximize} />

				{/* Utility & Window Controls */}
				<div
					className="electrobun-webkit-app-region-no-drag -mr-3 flex h-full items-center"
					style={NO_DRAG_STYLE}
				>
					<button
						type="button"
						onPointerDown={handleReloadPointerDown}
						onPointerUp={clearHoldTimer}
						onPointerLeave={clearHoldTimer}
						onPointerCancel={clearHoldTimer}
						onClick={handleReloadClick}
						disabled={isReloading}
						aria-busy={isReloading}
						className="group flex h-9 w-9 cursor-pointer items-center justify-center text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)] disabled:opacity-60"
						title="Click to refresh data · Hold to reload window"
						aria-label="Reload Window"
					>
						<RotateCw
							className={cn(
								"h-3.5 w-3.5 motion-reduce:transition-none",
								isReloading
									? "animate-spin motion-reduce:animate-none"
									: isHolding
										? "rotate-180 scale-90 transition-transform duration-500 ease-in"
										: "transition-transform duration-300 ease-out group-hover:rotate-45",
							)}
						/>
					</button>

					<button
						type="button"
						onClick={onToggleInspector}
						aria-pressed={inspectorOpen}
						className={cn(
							"flex h-9 w-9 cursor-pointer items-center justify-center transition-colors focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]",
							inspectorOpen
								? "bg-[var(--accent-prune-soft)] text-[var(--accent-prune)]"
								: "text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)]",
						)}
						title={
							inspectorOpen ? "Hide Details & Logs" : "Show Details & Logs"
						}
						aria-label="Toggle Details & Logs"
					>
						<SquareTerminal className="h-3.5 w-3.5" />
					</button>

					<button
						type="button"
						onClick={openAbout}
						className="flex h-9 w-9 cursor-pointer items-center justify-center text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
						title="About Prune"
						aria-label="About Prune"
					>
						<Info className="h-3.5 w-3.5" />
					</button>

					<div
						className="mx-1 h-4 w-px bg-[var(--border-subtle)]"
						aria-hidden="true"
					/>

					<button
						type="button"
						onClick={handleMinimize}
						className="flex h-9 w-11 cursor-pointer items-center justify-center text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
						title="Minimize"
						aria-label="Minimize Window"
					>
						<Minus className="h-3.5 w-3.5" />
					</button>

					<button
						type="button"
						onClick={handleMaximize}
						className="flex h-9 w-11 cursor-pointer items-center justify-center text-[var(--ink-muted)] transition-colors hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
						title={isMaximized ? "Restore" : "Maximize"}
						aria-label={isMaximized ? "Restore Window" : "Maximize Window"}
					>
						{isMaximized ? (
							<Copy className="h-3.5 w-3.5 rotate-180 scale-90" />
						) : (
							<Square className="h-3.5 w-3.5" />
						)}
					</button>

					<button
						type="button"
						onClick={handleClose}
						className="flex h-9 w-11 cursor-pointer items-center justify-center text-[var(--ink-muted)] transition-colors hover:bg-[var(--signal-danger)] hover:text-white focus-visible:outline-2 focus-visible:outline-[var(--border-focus)]"
						title="Close"
						aria-label="Close Window"
					>
						<X className="h-4 w-4" />
					</button>
				</div>
			</header>

			{!onOpenAbout && (
				<AboutModal
					open={isAboutOpen}
					onOpenChange={setIsAboutOpen}
					appVersion={appVersion}
					capabilities={capabilities}
				/>
			)}
		</>
	);
}
