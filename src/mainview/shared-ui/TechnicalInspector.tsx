import { Info, Layers, Terminal, X } from "lucide-react";
import type {
	JobLogEntry,
	JobRecord,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import type { InspectorTarget } from "./AppContext";
import {
	formatAccountingBasis,
	formatJobKind,
	formatJobStatus,
	formatTimestamp,
} from "./format";
import {
	Badge,
	KiboCodeBlock,
	ScrollArea,
	Separator,
	StatusIndicator,
} from "./primitives";

export function TechnicalInspector({
	capabilities,
	target,
	jobs,
	jobLogsById,
	onClose,
}: {
	capabilities: SystemCapabilities | null;
	target: InspectorTarget | null;
	jobs: JobRecord[];
	jobLogsById: Record<string, JobLogEntry[]>;
	onClose: () => void;
}) {
	const activeJob = target?.inspector.jobId
		? jobs.find((j) => j.id === target.inspector.jobId)
		: jobs[0];
	const logs = activeJob ? (jobLogsById[activeJob.id] ?? []) : [];

	return (
		<aside className="flex w-72 shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--surface-panel)] lg:w-[var(--inspector-width)]">
			<div className="flex h-[var(--topbar-height)] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] px-4">
				<div className="flex items-center gap-2">
					<Terminal className="h-3.5 w-3.5 text-[var(--accent-prune)] stroke-[1.5]" />
					<h2 className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
						Details &amp; Logs
					</h2>
				</div>
				<button
					type="button"
					onClick={onClose}
					aria-label="Close Details & Logs"
					className="rounded-[var(--radius-control)] p-1 text-[var(--ink-muted)] hover:bg-[var(--surface-hover)] hover:text-[var(--ink-primary)] cursor-pointer"
				>
					<X className="h-3.5 w-3.5" />
				</button>
			</div>

			<ScrollArea className="flex-1 p-4">
				<div className="space-y-4 text-xs">
					{target ? (
						<div className="space-y-3">
							<div>
								<div className="flex items-center justify-between gap-2">
									<div className="font-semibold text-[var(--ink-primary)]">
										{target.title}
									</div>
									{target.riskBadge && (
										<span className="shrink-0 text-xs text-[var(--ink-muted)]">
											{target.riskBadge}
										</span>
									)}
								</div>
								{target.subtitle && (
									<p className="mt-1 text-xs text-[var(--ink-muted)]">
										{target.subtitle}
									</p>
								)}
							</div>

							<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--ink-muted)]">
								{target.inspector.accountingBasis && (
									<span>
										Measured by:{" "}
										{formatAccountingBasis(target.inspector.accountingBasis)}
									</span>
								)}
								<span>{formatTimestamp(target.inspector.timestamp)}</span>
							</div>

							{target.inspector.notes && (
								<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-2.5 text-xs text-[var(--ink-muted)]">
									<div className="mb-1 flex items-center gap-1 font-medium text-[var(--ink-primary)]">
										<Info className="h-3 w-3 text-[var(--signal-info)]" />
										Notes
									</div>
									{target.inspector.notes}
								</div>
							)}

							{target.inspector.paths && target.inspector.paths.length > 0 && (
								<KiboCodeBlock
									label={`File & Item Paths (${target.inspector.paths.length})`}
									lines={target.inspector.paths}
								/>
							)}

							{target.inspector.argv && target.inspector.argv.length > 0 && (
								<KiboCodeBlock
									label="Exact Command Run"
									lines={[target.inspector.argv.join(" ")]}
								/>
							)}
						</div>
					) : (
						<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-3 text-xs text-[var(--ink-muted)]">
							Click any folder, cleanup item, update, or task to see its exact
							file paths, commands run, and how sizes are calculated.
						</div>
					)}

					<Separator />

					{activeJob && (
						<div className="space-y-2">
							<div className="flex items-center justify-between">
								<span className="text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
									Task Output ({formatJobKind(activeJob.kind)})
								</span>
								{activeJob.status === "failed" ? (
									<Badge tone="danger">
										{formatJobStatus(activeJob.status)}
									</Badge>
								) : (
									<StatusIndicator
										tone={activeJob.status === "succeeded" ? "ok" : "neutral"}
									>
										{formatJobStatus(activeJob.status)}
									</StatusIndicator>
								)}
							</div>
							{activeJob.argvPreview.length > 0 && (
								<KiboCodeBlock
									label="Command Preview"
									lines={[activeJob.argvPreview.join(" ")]}
								/>
							)}
							<KiboCodeBlock
								label={`Task Logs (${logs.length}, sensitive data hidden)`}
								lines={
									logs.length > 0
										? logs.slice(-50).map((l) => `[${l.stream}] ${l.line}`)
										: ["No log messages yet."]
								}
							/>
						</div>
					)}

					<Separator />

					<div className="space-y-1.5">
						<div className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wider text-[var(--ink-muted)]">
							<Layers className="h-3 w-3" />
							System Summary
						</div>
						<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-2.5 font-mono text-xs text-[var(--ink-muted)] space-y-1">
							<div>
								OS: {capabilities?.distroName ?? "Detecting..."} (
								{capabilities?.distroFamily ?? "unknown"})
							</div>
							<div>
								Software Sources:{" "}
								{capabilities?.packageManagers.join(", ") || "none"}
							</div>
							<div>
								Restore Snapshots:{" "}
								{capabilities?.snapshotTools.join(", ") || "not configured"}
								{capabilities?.snapperConfig
									? ` (${capabilities.snapperConfig})`
									: ""}
							</div>
							<div>
								Drives: {capabilities?.mounts.length ?? 0} scanned /{" "}
								{capabilities?.excludedMounts.length ?? 0} skipped
							</div>
							<div>
								Password Prompt:{" "}
								{capabilities?.hasPolkitAgent ? "Ready" : "Not detected"}
							</div>
						</div>
					</div>
				</div>
			</ScrollArea>
		</aside>
	);
}
