import {
	AlertTriangle,
	CheckCircle2,
	ChevronDown,
	ChevronUp,
	Copy,
	Info,
	PanelRight,
	RefreshCw,
	ShieldAlert,
	Square,
	Terminal,
	X,
} from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import type { ReactNode } from "react";
import { useAppShell } from "./AppContext";
import { useContextMenu } from "./ContextMenu";
import {
	cn,
	formatJobKind,
	formatJobLane,
	formatJobPhase,
	formatJobStatus,
} from "./format";
import {
	Badge,
	Button,
	Progress,
	StatusIndicator,
	Tooltip,
	TooltipContent,
	TooltipProvider,
	TooltipTrigger,
	useTokenDurationSec,
} from "./primitives";
import { SidebarNav } from "./SidebarNav";
import { TechnicalInspector } from "./TechnicalInspector";
import { TitleBar } from "./TitleBar";

export interface AppShellProps {
	children: ReactNode;
	onOpenAbout?: () => void;
}

export function AppShell({ children, onOpenAbout }: AppShellProps) {
	const shell = useAppShell();
	const { openContextMenu } = useContextMenu();
	const panelDurationSec = useTokenDurationSec("--duration-panel", 0.22);

	const activeJobs = shell.jobs.filter(
		(j) =>
			j.status === "running" ||
			j.status === "queued" ||
			j.status === "waiting-for-lock" ||
			j.status === "cancelling",
	);

	return (
		<TooltipProvider delayDuration={250}>
			<div
				className={cn(
					"h-screen w-screen overflow-hidden bg-transparent",
					shell.isMaximized ? "p-0" : "p-4",
				)}
			>
				<div
					className={cn(
						"flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--surface-canvas)] text-[var(--ink-primary)]",
						shell.isMaximized
							? "rounded-none border-0"
							: "rounded-[var(--radius-sheet)] border border-[var(--border-default)] [box-shadow:var(--shadow-window)]",
					)}
				>
					<TitleBar
						onRefreshData={() => void shell.refreshCapabilities()}
						capabilities={shell.capabilities}
						isMaximized={shell.isMaximized}
						onMaximizedChange={shell.setMaximized}
						inspectorOpen={shell.inspectorOpen}
						onToggleInspector={shell.toggleInspector}
						canToggleInspector
						onOpenAbout={onOpenAbout}
					/>
					<div className="flex min-h-0 flex-1 overflow-hidden">
						{/* Left Precision Rail (220px expanded, 64px collapsed or <1080px) */}
						<SidebarNav
							activeTab={shell.activeTab}
							onSelectTab={shell.navigate}
							capabilities={shell.capabilities}
							privilegeStatus={shell.privilegeStatus}
							trashSummary={shell.trashSummary}
							networkOnline={shell.networkOnline}
							activeJob={activeJobs[0] ?? null}
							onOpenCommandPalette={() => shell.setPaletteOpen(true)}
							onOpenHelperSetup={shell.openHelperSetup}
							onLockPrivilege={() => void shell.lockPrivilege()}
							onOpenJobDrawer={() => shell.setJobDrawerOpen(true)}
							onRunSmartScan={() => void shell.runSmartScan()}
						/>

						{/* Main Workspace Column */}
						<div className="flex min-w-0 flex-1 flex-col">
							{/* Workspace + Right Inspector */}
							<div className="flex min-h-0 flex-1">
								<main
									className={cn(
										"min-w-0 flex-1 overflow-y-auto",
										shell.activeTab === "overview"
											? "flex flex-col p-0"
											: "p-5",
									)}
								>
									<div
										className={cn(
											shell.activeTab === "overview" &&
												"px-5 pt-4 empty:hidden",
										)}
									>
										{/* Inline Degraded Banners */}
										{shell.capabilities &&
											!shell.capabilities.hasHelperInstalled && (
												<div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--signal-warn)]/50 bg-[var(--signal-warn-soft)] px-4 py-2.5 text-xs text-[var(--ink-primary)]">
													<div className="flex items-center gap-2">
														<ShieldAlert className="h-4 w-4 shrink-0 text-[var(--signal-warn)]" />
														<span className="select-text">
															<strong className="text-[var(--signal-warn)]">
																Admin Helper Not Set Up:
															</strong>{" "}
															{shell.capabilities.isImmutableOs
																? "Your system files are read-only (/usr is immutable). Install Prune as a system package to enable admin tasks."
																: "Set up Prune's background helper (in /usr/lib/prune/) with one password prompt to unlock system cleanup and updates—no restart needed."}
														</span>
													</div>
													<div className="flex items-center gap-2">
														{!shell.capabilities.isImmutableOs && (
															<Button
																size="sm"
																variant="primary"
																onClick={shell.openHelperSetup}
															>
																Set Up Admin Helper
															</Button>
														)}
														<Button
															size="sm"
															variant="outline"
															onClick={() => void shell.refreshCapabilities()}
														>
															<RefreshCw className="h-3 w-3" />
															Check Again
														</Button>
													</div>
												</div>
											)}

										{shell.capabilities?.hasHelperInstalled &&
											shell.capabilities.helperUpToDate === false &&
											!shell.capabilities.isImmutableOs && (
												<div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-card)] border border-[var(--signal-info)]/50 bg-[var(--signal-info-soft)] px-4 py-2.5 text-xs text-[var(--ink-primary)]">
													<div className="flex items-center gap-2">
														<Info className="h-4 w-4 shrink-0 text-[var(--signal-info)]" />
														<span className="select-text">
															<strong className="text-[var(--signal-info)]">
																Admin Helper Update Available:
															</strong>{" "}
															The installed admin helper doesn&apos;t match this
															version of Prune (
															{shell.capabilities.outdatedHelperFiles?.length ??
																1}{" "}
															file(s)). Updating takes one password prompt.
														</span>
													</div>
													<Button
														size="sm"
														variant="outline"
														onClick={shell.openHelperSetup}
													>
														Update Helper
													</Button>
												</div>
											)}

										{shell.capabilities?.isImmutableOs && (
											<div className="mb-4 flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--signal-info)]/50 bg-[var(--signal-info-soft)] px-4 py-2.5 text-xs text-[var(--ink-primary)]">
												<Info className="h-4 w-4 shrink-0 text-[var(--signal-info)]" />
												<span className="select-text">
													<strong className="text-[var(--signal-info)]">
														Read-Only System Mode:
													</strong>{" "}
													{shell.capabilities.immutableReason}. Core system
													package changes are disabled, but home storage, system
													monitor, Flatpak apps, log cleanup, and firmware
													updates still work.
												</span>
											</div>
										)}

										{shell.alerts.map((alert) => (
											// biome-ignore lint/a11y/noStaticElementInteractions: alert banner exposes contextual copy/dismiss menu
											<div
												key={alert.id}
												onContextMenu={(e) =>
													openContextMenu(
														e,
														[
															...(alert.actionLabel && alert.onAction
																? [
																		{
																			id: `alert-action-${alert.id}`,
																			label: alert.actionLabel,
																			onSelect: alert.onAction,
																		},
																	]
																: []),
															{
																id: `alert-copy-${alert.id}`,
																label: "Copy Notification",
																icon: <Copy className="h-3.5 w-3.5" />,
																onSelect: () => {
																	void navigator.clipboard?.writeText(
																		`${alert.title}: ${alert.message}`,
																	);
																},
															},
															{
																id: `alert-dismiss-${alert.id}`,
																label: "Dismiss Notification",
																icon: <X className="h-3.5 w-3.5" />,
																onSelect: () => shell.dismissAlert(alert.id),
															},
														],
														{ ariaLabel: "Notification actions" },
													)
												}
												className={cn(
													"mb-3 flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-card)] border px-4 py-2.5 text-xs",
													alert.tone === "danger" &&
														"border-[var(--signal-danger)]/50 bg-[var(--signal-danger-soft)]",
													alert.tone === "warn" &&
														"border-[var(--signal-warn)]/50 bg-[var(--signal-warn-soft)]",
													alert.tone === "info" &&
														"border-[var(--signal-info)]/50 bg-[var(--signal-info-soft)]",
													alert.tone === "ok" &&
														"border-[var(--signal-ok)]/40 bg-[var(--signal-ok-soft)]",
												)}
											>
												<div className="flex items-center gap-2">
													{alert.tone === "ok" ? (
														<CheckCircle2 className="h-4 w-4 shrink-0 text-[var(--signal-ok)]" />
													) : alert.tone === "info" ? (
														<Info className="h-4 w-4 shrink-0 text-[var(--signal-info)]" />
													) : (
														<AlertTriangle
															className={cn(
																"h-4 w-4 shrink-0",
																alert.tone === "danger"
																	? "text-[var(--signal-danger)]"
																	: "text-[var(--signal-warn)]",
															)}
														/>
													)}
													<span className="select-text">
														<strong>{alert.title}:</strong> {alert.message}
													</span>
												</div>
												<div className="flex items-center gap-2">
													{alert.actionLabel && alert.onAction && (
														<Button
															size="sm"
															variant="outline"
															onClick={alert.onAction}
														>
															{alert.actionLabel}
														</Button>
													)}
													<button
														type="button"
														onClick={() => shell.dismissAlert(alert.id)}
														aria-label="Dismiss notification"
														className="rounded p-1 hover:bg-[var(--surface-hover)] cursor-pointer"
													>
														<X className="h-3.5 w-3.5" />
													</button>
												</div>
											</div>
										))}
									</div>

									{children}
								</main>

								<AnimatePresence initial={false}>
									{shell.inspectorOpen && (
										<motion.div
											initial={{ opacity: 0, x: 16 }}
											animate={{ opacity: 1, x: 0 }}
											exit={{ opacity: 0, x: 16 }}
											transition={{
												duration: panelDurationSec,
												ease: [0.2, 0.8, 0.2, 1],
											}}
											className="flex shrink-0"
										>
											<TechnicalInspector
												capabilities={shell.capabilities}
												target={shell.inspectorTarget}
												jobs={shell.jobs}
												jobLogsById={shell.jobLogsById}
												onClose={shell.toggleInspector}
											/>
										</motion.div>
									)}
								</AnimatePresence>
							</div>

							{/* Collapsible Bottom Live Job Drawer (auto-peeks on mutation Executing) */}
							{/* biome-ignore lint/a11y/noStaticElementInteractions: bottom job drawer exposes contextual toggle actions */}
							<footer
								onContextMenu={(e) =>
									openContextMenu(
										e,
										[
											{
												id: "drawer-toggle",
												label: shell.jobDrawerOpen
													? "Hide Background Tasks"
													: "Show Background Tasks",
												icon: <Terminal className="h-3.5 w-3.5" />,
												onSelect: shell.toggleJobDrawer,
											},
											{
												id: "drawer-inspector",
												label: shell.inspectorOpen
													? "Hide Details & Logs"
													: "Show Details & Logs",
												icon: <PanelRight className="h-3.5 w-3.5" />,
												onSelect: shell.toggleInspector,
											},
										],
										{
											ariaLabel: "Background tasks menu",
											includeGlobal: true,
										},
									)
								}
								className="shrink-0 border-t border-[var(--border-subtle)] bg-[var(--surface-panel)]"
							>
								<button
									type="button"
									onClick={shell.toggleJobDrawer}
									aria-expanded={shell.jobDrawerOpen}
									className="flex h-8 w-full cursor-pointer items-center justify-between px-4 text-xs text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]"
								>
									<span className="inline-flex items-center gap-2">
										<Terminal className="h-3.5 w-3.5 text-[var(--accent-prune)]" />
										<span className="tabular">
											Background Tasks ({activeJobs.length} active,{" "}
											{shell.jobs.length} total)
										</span>
										{activeJobs[0] && (
											<Badge tone="accent">
												{formatJobKind(activeJobs[0].kind)}:{" "}
												{activeJobs[0].progressPct}%
											</Badge>
										)}
									</span>
									<span className="inline-flex items-center gap-1">
										<span>{shell.jobDrawerOpen ? "Hide" : "Show"}</span>
										{shell.jobDrawerOpen ? (
											<ChevronDown className="h-3.5 w-3.5" />
										) : (
											<ChevronUp className="h-3.5 w-3.5" />
										)}
									</span>
								</button>

								<AnimatePresence initial={false}>
									{shell.jobDrawerOpen && (
										<motion.div
											initial={{ height: 0, opacity: 0 }}
											animate={{ height: "auto", opacity: 1 }}
											exit={{ height: 0, opacity: 0 }}
											transition={{
												duration: panelDurationSec,
												ease: [0.2, 0.8, 0.2, 1],
											}}
											className="overflow-hidden border-t border-[var(--border-subtle)]"
										>
											<div className="max-h-44 overflow-y-auto px-4 py-2">
												{shell.jobs.length === 0 ? (
													<p className="py-2 text-xs text-[var(--ink-muted)]">
														No background tasks run yet.
													</p>
												) : (
													<div className="space-y-1.5">
														{shell.jobs.slice(0, 10).map((job) => {
															const canStop =
																job.status === "running" ||
																job.status === "queued" ||
																job.status === "waiting-for-lock";
															const guarded =
																job.cancelMode === "commit-guarded" ||
																job.status === "cancelling";
															return (
																// biome-ignore lint/a11y/noStaticElementInteractions: task row exposes inspect/copy/stop context menu
																<div
																	key={job.id}
																	onContextMenu={(e) =>
																		openContextMenu(
																			e,
																			[
																				{
																					id: `job-inspect-${job.id}`,
																					label: "Inspect Task Logs & Details",
																					icon: (
																						<Terminal className="h-3.5 w-3.5" />
																					),
																					onSelect: () =>
																						shell.selectJobForInspector(job),
																				},
																				...(job.argvPreview.length > 0
																					? [
																							{
																								id: `job-copy-cmd-${job.id}`,
																								label: "Copy Command Preview",
																								icon: (
																									<Copy className="h-3.5 w-3.5" />
																								),
																								onSelect: () => {
																									void navigator.clipboard?.writeText(
																										job.argvPreview.join(" "),
																									);
																								},
																							},
																						]
																					: []),
																				...(canStop
																					? [
																							{
																								type: "separator" as const,
																								id: `job-sep-${job.id}`,
																							},
																							{
																								id: `job-stop-${job.id}`,
																								label:
																									job.cancelMode ===
																									"commit-guarded"
																										? "Protected (Cannot Stop)"
																										: "Stop Task Safely",
																								icon: (
																									<Square className="h-3.5 w-3.5" />
																								),
																								tone: "danger" as const,
																								disabled: guarded,
																								onSelect: () =>
																									void shell.cancelJob(job.id),
																							},
																						]
																					: []),
																			],
																			{ ariaLabel: "Task actions" },
																		)
																	}
																	className="prune-row flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-1 text-xs"
																>
																	<button
																		type="button"
																		onClick={() =>
																			shell.selectJobForInspector(job)
																		}
																		className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
																	>
																		<span className="font-mono text-xs text-[var(--ink-muted)]">
																			[{formatJobLane(job.lane)}]
																		</span>
																		<span className="truncate font-medium text-[var(--ink-primary)]">
																			{formatJobKind(job.kind)}
																		</span>
																		{job.phase && (
																			<span className="text-xs text-[var(--ink-muted)]">
																				{formatJobPhase(job.phase)}
																			</span>
																		)}
																		<StatusIndicator
																			tone={
																				job.status === "succeeded"
																					? "ok"
																					: job.status === "failed"
																						? "danger"
																						: job.status === "cancelled" ||
																								job.status === "interrupted"
																							? "warn"
																							: "info"
																			}
																		>
																			{formatJobStatus(job.status)}
																		</StatusIndicator>
																		<div className="hidden w-24 sm:block">
																			<Progress value={job.progressPct} />
																		</div>
																		<span className="tabular font-mono text-xs text-[var(--ink-muted)]">
																			{job.progressPct}%
																		</span>
																	</button>
																	{canStop && (
																		<Tooltip>
																			<TooltipTrigger asChild>
																				<span>
																					<Button
																						size="sm"
																						variant={
																							guarded ? "secondary" : "danger"
																						}
																						disabled={guarded}
																						onClick={() =>
																							void shell.cancelJob(job.id)
																						}
																					>
																						{job.cancelMode === "commit-guarded"
																							? "Protected"
																							: job.status === "cancelling"
																								? "Stopping..."
																								: "Stop"}
																					</Button>
																				</span>
																			</TooltipTrigger>
																			<TooltipContent>
																				{job.cancelMode === "commit-guarded"
																					? "Cannot stop while a software or firmware installation is actively writing changes."
																					: "Stop this task safely."}
																			</TooltipContent>
																		</Tooltip>
																	)}
																</div>
															);
														})}
													</div>
												)}
											</div>
										</motion.div>
									)}
								</AnimatePresence>
							</footer>
						</div>
					</div>
				</div>
			</div>
		</TooltipProvider>
	);
}
