/**
 * @file PermissionGate.tsx
 * @description Startup permission gate screen that prompts the user to install or update Prune's privileged helper before unlocking the workspace.
 * @architecture Renders a framed window with `TitleBar` and evaluates `SystemCapabilities` via `resolvePermissionGateState`.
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
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { useContextMenu } from "./ContextMenu";
import { cn } from "./format";
import { Button } from "./primitives";
import type { ShellAlert } from "./shell-store";
import { TitleBar } from "./TitleBar";

export type PermissionGateState = "checking" | "required" | "ready";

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
			<p className="leading-relaxed">
				{isUpdate
					? "A newer version of Prune's background helper is needed so system cleanup, updates, and maintenance tasks stay safe and reliable."
					: "Prune needs your permission to safely clean system caches, apply software updates, and run maintenance tasks."}
			</p>
			<div className="space-y-2 rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-3">
				<div className="flex items-start gap-2.5">
					<ShieldCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-prune)]" />
					<span>
						You&apos;ll only see a single system password prompt—no terminal
						commands or restart required.
					</span>
				</div>
				<div className="flex items-start gap-2.5">
					<Lock className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-prune)]" />
					<span>
						Only verified maintenance actions are allowed, and you stay in
						control of every change.
					</span>
				</div>
				<div className="flex items-start gap-2.5">
					<Sparkles className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--accent-prune)]" />
					<span>
						Once enabled, Prune unlocks immediately and opens your dashboard.
					</span>
				</div>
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
 * Displays the capability-check loading state or the admin-helper setup gate before the main workspace unlocks.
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
	const { openContextMenu } = useContextMenu();
	const isUpdate = Boolean(
		capabilities?.hasHelperInstalled && capabilities.helperUpToDate === false,
	);
	const latestAlert = alerts[0] ?? null;

	const handlePermissionCardContextMenu = (
		e: React.MouseEvent<HTMLDivElement>,
	) => {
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

				<main className="flex flex-1 items-center justify-center p-6">
					{/* biome-ignore lint/a11y/noStaticElementInteractions: permission card exposes contextual actions */}
					<div
						onContextMenu={handlePermissionCardContextMenu}
						className="w-full max-w-md rounded-[var(--radius-sheet)] border border-[var(--border-default)] bg-[var(--surface-panel)] p-6 [box-shadow:var(--shadow-overlay)]"
					>
						<div className="flex flex-col items-center text-center">
							<div className="flex h-14 w-14 items-center justify-center rounded-2xl border border-[var(--border-default)] bg-[var(--surface-recessed)] p-2">
								<img
									src="/icons/icon-192.png"
									alt="Prune"
									className="h-full w-full rounded-xl object-contain"
								/>
							</div>
							<span className="mt-3 font-display text-xl font-medium tracking-tight text-[var(--ink-primary)]">
								Prune
							</span>
							<span className="text-xs text-[var(--ink-muted)]">
								Linux System Maintenance
							</span>
						</div>

						{gateState === "checking" ? (
							<div className="mt-6 flex items-center justify-center gap-2 rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-4 py-3 text-xs text-[var(--ink-muted)]">
								<Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent-prune)]" />
								<span>Checking system permissions...</span>
							</div>
						) : (
							<div className="mt-5 space-y-4">
								<div className="text-center">
									<h1 className="text-sm font-semibold text-[var(--ink-primary)]">
										{isUpdate
											? "Update Admin Permissions"
											: "Admin Permissions Required"}
									</h1>
								</div>

								<PermissionPromptBody isUpdate={isUpdate} />

								{latestAlert && (
									<div className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--signal-warn)]/40 bg-[var(--signal-warn-soft)] px-3 py-2 text-xs text-[var(--ink-primary)]">
										<AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-[var(--signal-warn)]" />
										<div className="min-w-0 flex-1 select-text">
											<div className="font-medium">{latestAlert.title}</div>
											<div className="text-[var(--ink-muted)]">
												{latestAlert.message}
											</div>
										</div>
									</div>
								)}

								<div className="flex items-center justify-end gap-2 pt-1">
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
								</div>
							</div>
						)}
					</div>
				</main>
			</div>
		</div>
	);
}
