import { AlertTriangle, Clock, RotateCcw, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { ActionHistoryDto, TrashItemDto } from "#shared/schemas/system.ts";
import {
	rpc,
	subscribeJobUpdates,
	subscribeTrashUpdates,
} from "../../rpc-client";
import { useAppShell } from "../../shared-ui/AppContext";
import {
	formatBytes,
	formatDomainLabel,
	formatHistoryStatus,
	formatTimestamp,
} from "../../shared-ui/format";
import { NAV_ICON_BY_ID } from "../../shared-ui/nav-items";
import {
	Button,
	Checkbox,
	KiboCodeBlock,
	ModalSheet,
	PanelCard,
	StatusIndicator,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../shared-ui/primitives";
import { buildRollbackCommand } from "./rollback";

export function TrashHistoryPanel() {
	const shell = useAppShell();
	const [tab, setTab] = useState<"trash" | "history">("trash");
	const [trashItems, setTrashItems] = useState<TrashItemDto[]>([]);
	const [historyItems, setHistoryItems] = useState<ActionHistoryDto[]>([]);
	const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
	const [purgeConfirmOpen, setPurgeConfirmOpen] = useState(false);
	const [submittingAction, setSubmittingAction] = useState<
		"restore" | "purge" | null
	>(null);

	const refreshAll = useCallback(async () => {
		const [tRes, hRes] = await Promise.all([
			rpc.request.listTrashItems({ includeResolved: false }),
			rpc.request.getActionHistory({ limit: 80 }),
		]);
		if (tRes.ok) setTrashItems(tRes.data);
		if (hRes.ok) setHistoryItems(hRes.data);
	}, []);

	useEffect(() => {
		void refreshAll();
		const unsubTrash = subscribeTrashUpdates(() => void refreshAll());
		const unsubJob = subscribeJobUpdates((job) => {
			if (
				job.status === "succeeded" ||
				job.kind === "trash_restore" ||
				job.kind === "trash_purge"
			) {
				void refreshAll();
			}
		});
		return () => {
			unsubTrash();
			unsubJob();
		};
	}, [refreshAll]);

	const selectedItems = trashItems.filter((i) => selectedIds.has(i.id));
	const selectedBytes = selectedItems.reduce((s, i) => s + i.sizeBytes, 0);

	const handleRestoreSelected = async () => {
		if (selectedIds.size === 0 || submittingAction) return;
		setSubmittingAction("restore");
		try {
			const res = await rpc.request.restoreTrashItems({
				ids: [...selectedIds],
			});
			if (res.ok) setSelectedIds(new Set());
			else shell.reportRpcError(res.error);
		} finally {
			setSubmittingAction(null);
		}
	};

	const handlePurgeSelected = async () => {
		if (selectedIds.size === 0 || submittingAction) return;
		setSubmittingAction("purge");
		try {
			const res = await rpc.request.purgeTrashItems({
				ids: [...selectedIds],
			});
			if (res.ok) {
				setSelectedIds(new Set());
				setPurgeConfirmOpen(false);
			} else {
				shell.reportRpcError(res.error);
			}
		} finally {
			setSubmittingAction(null);
		}
	};

	const TrashHistoryIcon = NAV_ICON_BY_ID["trash-history"];

	return (
		<div className="space-y-4">
			<Tabs value={tab} onValueChange={(v) => setTab(v as "trash" | "history")}>
				<div className="flex flex-wrap items-center justify-between gap-3">
					<TabsList>
						<TabsTrigger value="trash">
							Prune Trash ({trashItems.length})
						</TabsTrigger>
						<TabsTrigger value="history">
							Activity History ({historyItems.length})
						</TabsTrigger>
					</TabsList>

					{tab === "trash" && trashItems.length > 0 && (
						<div className="flex items-center gap-2">
							<Button
								size="sm"
								variant="secondary"
								disabled={selectedIds.size === 0 || submittingAction !== null}
								onClick={() => void handleRestoreSelected()}
							>
								<RotateCcw className="h-3.5 w-3.5" />
								{submittingAction === "restore"
									? "Restoring..."
									: `Restore (${selectedIds.size})`}
							</Button>
							<Button
								size="sm"
								variant="danger"
								disabled={selectedIds.size === 0 || submittingAction !== null}
								onClick={() => setPurgeConfirmOpen(true)}
							>
								<Trash2 className="h-3.5 w-3.5" />
								Delete Permanently ({formatBytes(selectedBytes)})
							</Button>
						</div>
					)}
				</div>

				{/* Tab 1: Isolated Prune Staging Trash */}
				<TabsContent value="trash" className="mt-4">
					<PanelCard className="space-y-3">
						<div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--ink-muted)]">
							<span>
								Safely held in Prune&apos;s separate trash folder (
								<code className="font-mono">$XDG_DATA_HOME/prune/trash/</code>).
								Restoring never overwrites newer files.
							</span>
							<span className="inline-flex items-center gap-1.5 text-xs text-[var(--ink-muted)]">
								<Clock className="h-3.5 w-3.5 shrink-0" />
								Auto-delete:{" "}
								{shell.settings?.trashAutoPurge === "14d"
									? "14 days"
									: shell.settings?.trashAutoPurge === "30d"
										? "30 days"
										: shell.settings?.trashAutoPurge === "90d"
											? "90 days"
											: "Off"}
							</span>
						</div>

						{trashItems.length === 0 ? (
							<p className="py-8 text-center text-xs text-[var(--ink-muted)]">
								Prune Trash is empty.
							</p>
						) : (
							<div className="space-y-1.5">
								<div className="flex items-center justify-between px-3 py-1 text-xs text-[var(--ink-muted)]">
									<div className="inline-flex items-center gap-2">
										<Checkbox
											id="trash-select-all"
											aria-label="Select all trash items"
											checked={
												trashItems.length > 0 &&
												trashItems.every((i) => selectedIds.has(i.id))
											}
											onCheckedChange={(checked) => {
												if (checked) {
													setSelectedIds(new Set(trashItems.map((i) => i.id)));
												} else {
													setSelectedIds(new Set());
												}
											}}
										/>
										<label
											htmlFor="trash-select-all"
											className="cursor-pointer select-none"
										>
											Select all ({selectedIds.size} of {trashItems.length})
										</label>
									</div>
								</div>
								{trashItems.map((item) => (
									<div
										key={item.id}
										className="prune-row flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs"
									>
										<div className="flex min-w-0 flex-1 items-center gap-2.5">
											<Checkbox
												aria-label={`Select ${item.originalPath}`}
												checked={selectedIds.has(item.id)}
												onCheckedChange={(checked) =>
													setSelectedIds((prev) => {
														const next = new Set(prev);
														if (checked) next.add(item.id);
														else next.delete(item.id);
														return next;
													})
												}
											/>
											<div className="min-w-0 flex-1">
												<div className="truncate font-mono text-xs font-medium text-[var(--ink-primary)]">
													{item.originalPath}
												</div>
												<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--ink-muted)]">
													<span>Moved {formatTimestamp(item.createdAt)}</span>
													<span>Expires {formatTimestamp(item.expiresAt)}</span>
												</div>
											</div>
										</div>
										<div className="shrink-0 font-mono text-xs tabular text-[var(--ink-muted)]">
											{formatBytes(item.sizeBytes)}
										</div>
									</div>
								))}
							</div>
						)}
					</PanelCard>
				</TabsContent>

				{/* Tab 2: Kibo-UI Style Action History Timeline */}
				<TabsContent value="history" className="mt-4">
					<PanelCard>
						{historyItems.length === 0 ? (
							<p className="py-8 text-center text-xs text-[var(--ink-muted)]">
								No activity recorded yet.
							</p>
						) : (
							<div className="relative space-y-4 pl-5 before:absolute before:bottom-2 before:left-2 before:top-2 before:w-px before:bg-[var(--border-default)]">
								{historyItems.map((entry) => {
									const rollbackCli = buildRollbackCommand(
										entry,
										shell.capabilities,
									);
									return (
										<div key={entry.id} className="relative space-y-2 text-xs">
											<span className="absolute -left-[17px] top-1.5 h-2.5 w-2.5 rounded-full border border-[var(--surface-panel)] bg-[var(--accent-prune)]" />
											<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] p-3 space-y-2">
												<div className="flex flex-wrap items-center justify-between gap-2">
													<div className="flex flex-wrap items-center gap-2">
														<TrashHistoryIcon className="h-3.5 w-3.5 text-[var(--ink-muted)] stroke-[1.5]" />
														<span className="font-medium text-[var(--ink-primary)]">
															{entry.summary}
														</span>
														<StatusIndicator
															tone={
																entry.status === "succeeded"
																	? "ok"
																	: entry.status === "cancelled"
																		? "warn"
																		: "danger"
															}
														>
															{formatHistoryStatus(entry.status)}
														</StatusIndicator>
														{entry.rollbackRef && (
															<span className="font-mono text-xs text-[var(--ink-muted)]">
																Snapshot: {entry.rollbackRef}
															</span>
														)}
													</div>
													<div className="flex items-center gap-2">
														{entry.bytesDelta !== 0 && (
															<span className="font-mono text-xs text-[var(--accent-prune)] tabular">
																{formatBytes(entry.bytesDelta)}
															</span>
														)}
														<Button
															size="sm"
															variant="ghost"
															onClick={() =>
																shell.inspectTarget({
																	title: `${formatDomainLabel(entry.domain)}: ${entry.actionType}`,
																	subtitle: entry.summary,
																	riskBadge: formatHistoryStatus(entry.status),
																	inspector: entry.inspector,
																})
															}
														>
															Details
														</Button>
													</div>
												</div>
												<div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-[var(--ink-muted)]">
													<span>{formatTimestamp(entry.createdAt)}</span>
													<span>{formatDomainLabel(entry.domain)}</span>
												</div>
												{rollbackCli && (
													<KiboCodeBlock
														label="Terminal Rollback Command"
														lines={[rollbackCli]}
													/>
												)}
											</div>
										</div>
									);
								})}
							</div>
						)}
					</PanelCard>
				</TabsContent>
			</Tabs>

			{/* Permanent Purge Preview Confirmation */}
			<ModalSheet
				open={purgeConfirmOpen}
				onOpenChange={setPurgeConfirmOpen}
				title="Permanently Delete Selected Files?"
				description="This permanently deletes only the selected items from Prune Trash. This cannot be undone."
				footer={
					<>
						<Button
							variant="secondary"
							disabled={submittingAction === "purge"}
							onClick={() => setPurgeConfirmOpen(false)}
						>
							Cancel
						</Button>
						<Button
							variant="danger"
							disabled={submittingAction === "purge"}
							onClick={() => void handlePurgeSelected()}
						>
							{submittingAction === "purge"
								? "Deleting..."
								: `Delete ${selectedItems.length} Item(s) (${formatBytes(selectedBytes)})`}
						</Button>
					</>
				}
			>
				<div className="flex items-start gap-2 rounded-[var(--radius-control)] border border-[var(--signal-danger)]/50 bg-[var(--signal-danger-soft)] p-3 text-xs">
					<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--signal-danger)]" />
					<span>
						Deleting {selectedItems.length} item(s) frees{" "}
						<strong className="font-mono">{formatBytes(selectedBytes)}</strong>{" "}
						permanently. Your desktop Trash will not be touched.
					</span>
				</div>
			</ModalSheet>
		</div>
	);
}
