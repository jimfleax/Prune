/**
 * @file PermissionGate.tsx
 * @description Startup permission gate screen that prompts the user to install or update Prune's privileged helper before unlocking the workspace.
 * @architecture Renders a framed window with `TitleBar` and a cardless centered layout sharing `PRUNE_MARK_LAYOUT_ID` with `BootScreen`.
 * @agent_note Immutable OSes bypass the helper requirement (`"ready"`); `PermissionPromptBody` is also reused in helper-setup modals.
 */

import {
	AlertTriangle,
	Loader2,
	Lock,
	RefreshCw,
	ShieldCheck,
	Sparkles,
} from "lucide-react";
import { motion } from "motion/react";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { useContextMenu } from "./ContextMenu";
import { cn } from "./format";
import {
	getScaledPruneMarkSizePx,
	PRUNE_MARK_EASE,
	PRUNE_MARK_LAYOUT_ID,
	PruneFormedMark,
} from "./PruneMark";
import { Button, useReducedMotionPreference } from "./primitives";
import type { ShellAlert } from "./shell-store";
import { TitleBar } from "./TitleBar";

export type PermissionGateState = "checking" | "required" | "ready";

export const PERMISSION_MARK_SCALE = 0.8;
export const PERMISSION_MARK_SIZE_PX = getScaledPruneMarkSizePx(
	PERMISSION_MARK_SCALE,
);

const PERMISSION_ASSURANCES = [
	{
		id: "single-prompt",
		icon: ShieldCheck,
		text: "You'll only see a single system password prompt—no terminal commands or restart required.",
	},
	{
		id: "verified-actions",
		icon: Lock,
		text: "Only verified maintenance actions are allowed, and you stay in control of every change.",
	},
	{
		id: "instant-unlock",
		icon: Sparkles,
		text: "Once enabled, Prune unlocks immediately and opens your dashboard.",
	},
] as const;

function getPermissionLeadCopy(isUpdate: boolean): string {
	return isUpdate
		? "A newer version of Prune's background helper is needed so system cleanup, updates, and maintenance tasks stay safe and reliable."
		: "Prune needs your permission to safely clean system caches, apply software updates, and run maintenance tasks.";
}

/**
 * Determines whether the app should wait, block on the permission screen,
 * or unlock and render the full workspace.
 * @param capabilities - Detected system capabilities, or `null` while loading.
 * @returns `"checking"`, `"required"`, or `"ready"`.
 */
export function resolvePermissionGateState(
	capabilities: SystemCapabilities | null,
): PermissionGateState {
	if (!capabilities) return "checking";
	if (capabilities.isImmutableOs) return "ready";
	if (
		!capabilities.hasHelperInstalled ||
		capabilities.helperUpToDate === false
	) {
		return "required";
	}
	return "ready";
}

/**
 * Renders the explanatory body copy and privilege-safety assurances for helper installation or update prompts.
 * @component
 * @param props - Whether the prompt is for updating an existing helper (`isUpdate`).
 * @returns The rendered prompt body content.
 */
export function PermissionPromptBody({ isUpdate }: { isUpdate: boolean }) {
	return (
		<div className="space-y-3 text-xs text-[var(--ink-muted)] select-text">
			<p className="leading-relaxed">{getPermissionLeadCopy(isUpdate)}</p>
			<div className="space-y-2 rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-3">
				{PERMISSION_ASSURANCES.map(({ id, icon: Icon, text }) => (
					<div key={id} className="flex items-start gap-2.5">
						<Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-prune)]" />
						<span>{text}</span>
					</div>
				))}
			</div>
		</div>
	);
}

/** Props for the {@link PermissionGate} component. */
export interface PermissionGateProps {
	gateState: Exclude<PermissionGateState, "ready">;
	capabilities: SystemCapabilities | null;
	installingHelper: boolean;
	isMaximized: boolean;
	alerts: ShellAlert[];
	onMaximizedChange: (maximized: boolean) => void;
	onEnablePermissions: () => void;
	onRefreshCapabilities: () => void;
	onOpenAbout?: () => void;
}

/**
 * Displays the capability-check loading state or the cardless admin-helper setup gate before the main workspace unlocks.
 * @component
 * @param props - Gate state, capabilities, alert banners, and action callbacks.
 * @returns The rendered permission gate screen.
 */
export function PermissionGate({
	gateState,
	capabilities,
	installingHelper,
	isMaximized,
	alerts,
	onMaximizedChange,
	onEnablePermissions,
	onRefreshCapabilities,
	onOpenAbout,
}: PermissionGateProps) {
	const reduced = useReducedMotionPreference();
	const { openContextMenu } = useContextMenu();
	const isUpdate = Boolean(
		capabilities?.hasHelperInstalled && capabilities.helperUpToDate === false,
	);
	const latestAlert = alerts[0] ?? null;

	const handlePermissionContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
		if (gateState !== "required") return;
		openContextMenu(
			e,
			[
				{
					id: "perm-enable",
					label: isUpdate ? "Update Permissions" : "Allow Admin Permissions",
					icon: <ShieldCheck className="h-3.5 w-3.5" />,
					disabled: installingHelper,
					tone: "accent",
					onSelect: onEnablePermissions,
				},
				{
					id: "perm-recheck",
					label: "Recheck System Permissions",
					icon: <RefreshCw className="h-3.5 w-3.5" />,
					disabled: installingHelper,
					onSelect: onRefreshCapabilities,
				},
			],
			{
				ariaLabel: "Permission setup menu",
			},
		);
	};

	return (
		<div
			className={cn(
				"h-screen w-screen overflow-hidden bg-transparent",
				isMaximized ? "p-0" : "p-4",
			)}
		>
			<div
				className={cn(
					"flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--surface-canvas)] text-[var(--ink-primary)]",
					isMaximized
						? "rounded-none border-0"
						: "rounded-[var(--radius-sheet)] border border-[var(--border-default)] [box-shadow:var(--shadow-window)]",
				)}
			>
				<TitleBar
					onRefreshData={onRefreshCapabilities}
					capabilities={capabilities}
					isMaximized={isMaximized}
					onMaximizedChange={onMaximizedChange}
					inspectorOpen={false}
					onToggleInspector={() => {}}
					onOpenAbout={onOpenAbout}
				/>

				<main className="relative flex flex-1 flex-col items-center justify-center overflow-y-auto p-8 select-none">
					{/* biome-ignore lint/a11y/noStaticElementInteractions: permission gate surface exposes contextual actions */}
					<div
						onContextMenu={handlePermissionContextMenu}
						className="relative flex w-full max-w-md flex-col items-center text-center"
					>
						{/* Soft ambient radial wash carried through from BootScreen */}
						<div
							aria-hidden="true"
							className="pointer-events-none absolute -top-24 left-1/2 h-64 w-64 -translate-x-1/2 rounded-full opacity-15 blur-3xl"
							style={{
								background:
									"radial-gradient(circle, var(--accent-prune) 0%, transparent 70%)",
							}}
						/>

						{/* Boot-formed emblem resized slightly and translated upward */}
						<motion.div
							layoutId={PRUNE_MARK_LAYOUT_ID}
							transition={{
								layout: {
									duration: reduced ? 0.1 : 0.45,
									ease: PRUNE_MARK_EASE,
								},
							}}
							role="img"
							aria-label="Prune"
							style={{
								width: PERMISSION_MARK_SIZE_PX,
								height: PERMISSION_MARK_SIZE_PX,
							}}
							className="relative flex shrink-0 items-center justify-center"
						>
							<PruneFormedMark scale={PERMISSION_MARK_SCALE} />
						</motion.div>

						{gateState === "checking" ? (
							<motion.div
								initial={{ opacity: 0 }}
								animate={{ opacity: 1 }}
								transition={{
									duration: reduced ? 0.1 : 0.25,
									ease: PRUNE_MARK_EASE,
								}}
								className="mt-6 flex items-center justify-center gap-2 text-xs text-[var(--ink-muted)]"
							>
								<Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-prune)]" />
								<span>Checking system permissions...</span>
							</motion.div>
						) : (
							<>
								<motion.div
									initial={reduced ? { opacity: 0 } : { opacity: 0, y: 10 }}
									animate={{ opacity: 1, y: 0 }}
									transition={{
										duration: reduced ? 0.1 : 0.32,
										delay: reduced ? 0 : 0.12,
										ease: PRUNE_MARK_EASE,
									}}
									className="mt-5 flex w-full flex-col items-center"
								>
									<h1 className="font-display text-lg font-medium tracking-tight text-[var(--ink-primary)]">
										{isUpdate
											? "Update Admin Permissions"
											: "Admin Permissions Required"}
									</h1>

									<p className="mt-2 max-w-sm text-[13px] leading-relaxed text-[var(--ink-muted)] select-text">
										{getPermissionLeadCopy(isUpdate)}
									</p>

									<ul className="mt-5 w-full max-w-sm space-y-2.5 text-left text-xs text-[var(--ink-muted)] select-text">
										{PERMISSION_ASSURANCES.map(({ id, icon: Icon, text }) => (
											<li key={id} className="flex items-start gap-2.5">
												<Icon className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-prune)]" />
												<span className="leading-relaxed">{text}</span>
											</li>
										))}
									</ul>

									{latestAlert && (
										<motion.div
											initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
											animate={{ opacity: 1, y: 0 }}
											transition={{
												duration: reduced ? 0.1 : 0.2,
												ease: PRUNE_MARK_EASE,
											}}
											className="mt-5 flex w-full max-w-sm items-start gap-2 rounded-[var(--radius-control)] border border-[var(--signal-warn)]/40 bg-[var(--signal-warn-soft)] px-3 py-2 text-left text-xs text-[var(--ink-primary)]"
										>
											<AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--signal-warn)]" />
											<div className="min-w-0 flex-1 select-text">
												<div className="font-medium">{latestAlert.title}</div>
												<div className="text-[var(--ink-muted)]">
													{latestAlert.message}
												</div>
											</div>
										</motion.div>
									)}
								</motion.div>

								<motion.div
									initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
									animate={{ opacity: 1, y: 0 }}
									transition={{
										duration: reduced ? 0.1 : 0.28,
										delay: reduced ? 0 : 0.2,
										ease: PRUNE_MARK_EASE,
									}}
									className="mt-6 flex flex-wrap items-center justify-center gap-2.5"
								>
									<Button
										variant="outline"
										disabled={installingHelper}
										onClick={onRefreshCapabilities}
									>
										<RefreshCw className="h-3.5 w-3.5" />
										Recheck
									</Button>
									<Button
										variant="primary"
										disabled={installingHelper}
										onClick={onEnablePermissions}
									>
										{installingHelper ? (
											<>
												<Loader2 className="h-3.5 w-3.5 animate-spin" />
												Waiting for Password...
											</>
										) : isUpdate ? (
											"Update Permissions"
										) : (
											"Allow Admin Permissions"
										)}
									</Button>
								</motion.div>
							</>
						)}
					</div>
				</main>
			</div>
		</div>
	);
}
