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
import { cn } from "./format";

const LONG_PRESS_MS = 600;
const MIN_SPIN_MS = 500;
const HARD_RELOAD_FALLBACK_MS = 2000;

const DRAG_STYLE = { "--electrobun-app-region": "drag" } as CSSProperties;
const NO_DRAG_STYLE = { "--electrobun-app-region": "no-drag" } as CSSProperties;

export interface TitleBarProps {
	onRefreshData?: () => void | Promise<void>;
	capabilities: SystemCapabilities | null;
	isMaximized: boolean;
	onMaximizedChange: (maximized: boolean) => void;
	inspectorOpen: boolean;
	onToggleInspector: () => void;
}

export function TitleBar({
	onRefreshData,
	capabilities,
	isMaximized,
	onMaximizedChange,
	inspectorOpen,
	onToggleInspector,
}: TitleBarProps) {
	const [appVersion, setAppVersion] = useState("");
	const [isAboutOpen, setIsAboutOpen] = useState(false);
	const [isReloading, setIsReloading] = useState(false);
	const [isHolding, setIsHolding] = useState(false);
	const [contextMenu, setContextMenu] = useState<{
		x: number;
		y: number;
	} | null>(null);

	const reloadTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const longPressTriggeredRef = useRef(false);
	const isMountedRef = useRef(true);
	const menuRef = useRef<HTMLDivElement | null>(null);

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

	useEffect(() => {
		if (!contextMenu) return;

		const handlePointerDown = (ev: MouseEvent) => {
			if (menuRef.current && !menuRef.current.contains(ev.target as Node)) {
				setContextMenu(null);
			}
		};
		const handleKeyDown = (ev: KeyboardEvent) => {
			if (ev.key === "Escape") {
				setContextMenu(null);
			}
		};

		window.addEventListener("mousedown", handlePointerDown);
		window.addEventListener("keydown", handleKeyDown);
		return () => {
			window.removeEventListener("mousedown", handlePointerDown);
			window.removeEventListener("keydown", handleKeyDown);
		};
	}, [contextMenu]);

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

	const handleTitleBarContextMenu = (e: React.MouseEvent<HTMLElement>) => {
		e.preventDefault();
		const menuWidth = 200;
		const menuHeight = 250;
		const x = Math.min(
			e.clientX,
			Math.max(8, window.innerWidth - menuWidth - 8),
		);
		const y = Math.min(
			e.clientY,
			Math.max(8, window.innerHeight - menuHeight - 8),
		);
		setContextMenu({ x, y });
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
						src="/icons/prune-mark-transparent-32.png"
						srcSet="/icons/prune-mark-transparent-32.png 1x, /icons/prune-mark-transparent-64.png 2x"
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
						onClick={() => setIsAboutOpen(true)}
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

			{contextMenu && (
				<div
					ref={menuRef}
					role="menu"
					aria-label="Window menu"
					style={{ left: contextMenu.x, top: contextMenu.y }}
					className="fixed z-[var(--z-popover)] w-48 rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-elevated)] p-1 text-xs text-[var(--ink-primary)] [box-shadow:var(--shadow-popover)]"
				>
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setContextMenu(null);
							void handleSoftRefresh();
						}}
						className="flex w-full cursor-pointer items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
					>
						<RefreshCw className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
						<span>Refresh Data</span>
					</button>
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setContextMenu(null);
							handleHardReload();
						}}
						className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[4px] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
					>
						<span className="flex items-center gap-2">
							<RotateCw className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
							<span>Reload Window</span>
						</span>
						<span className="font-mono text-[10px] text-[var(--ink-muted)]">
							Ctrl+R
						</span>
					</button>
					<div className="my-1 h-px bg-[var(--border-subtle)]" />
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setContextMenu(null);
							handleMinimize();
						}}
						className="flex w-full cursor-pointer items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
					>
						<Minus className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
						<span>Minimize</span>
					</button>
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setContextMenu(null);
							handleMaximize();
						}}
						className="flex w-full cursor-pointer items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
					>
						{isMaximized ? (
							<Copy className="h-3.5 w-3.5 rotate-180 scale-90 text-[var(--ink-muted)]" />
						) : (
							<Square className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
						)}
						<span>{isMaximized ? "Restore Window" : "Maximize Window"}</span>
					</button>
					<div className="my-1 h-px bg-[var(--border-subtle)]" />
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setContextMenu(null);
							setIsAboutOpen(true);
						}}
						className="flex w-full cursor-pointer items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left hover:bg-[var(--surface-hover)]"
					>
						<Info className="h-3.5 w-3.5 text-[var(--ink-muted)]" />
						<span>About Prune</span>
					</button>
					<div className="my-1 h-px bg-[var(--border-subtle)]" />
					<button
						type="button"
						role="menuitem"
						onClick={() => {
							setContextMenu(null);
							handleClose();
						}}
						className="flex w-full cursor-pointer items-center gap-2 rounded-[4px] px-2.5 py-1.5 text-left text-[var(--signal-danger)] hover:bg-[var(--signal-danger-soft)]"
					>
						<X className="h-3.5 w-3.5" />
						<span>Close Window</span>
					</button>
				</div>
			)}

			<AboutModal
				open={isAboutOpen}
				onOpenChange={setIsAboutOpen}
				appVersion={appVersion}
				capabilities={capabilities}
			/>
		</>
	);
}
