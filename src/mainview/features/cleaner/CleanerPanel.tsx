/**
 * @file CleanerPanel.tsx
 * @description System cleaner feature panel displaying tiered cleanup targets, dry-run previews, and confirmation sheets.
 * @architecture Feature slice in `src/mainview/features/cleaner/` communicating with the backend via `rpc.request` and `subscribeJobUpdates`.
 * @agent_note Enforces `previewHash` verification, `high-friction` phrase confirmation, and `EXDEV` cross-device fallback prompts.
 */
import {
	AlertTriangle,
	CheckSquare,
	Copy,
	Info,
	Lock,
	RefreshCw,
	ShieldCheck,
	Square,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { resolveApplyErrorOutcome } from "#mainview/shared-ui/error-handling.ts";
import type {
	CleanupPreviewItem,
	CleanupRiskTier,
	CleanupTargetId,
} from "#shared/schemas/cleaner.ts";
import { Input } from "@/components/ui/input";
import { rpc, subscribeJobUpdates } from "../../rpc-client";
import { useAppShell } from "../../shared-ui/AppContext";
import { useContextMenu } from "../../shared-ui/ContextMenu";
import { formatBytes } from "../../shared-ui/format";
import { NAV_ICON_BY_ID } from "../../shared-ui/nav-items";
import {
	Accordion,
	AccordionContent,
	AccordionItem,
	AccordionTrigger,
	Button,
	Checkbox,
	KiboCodeBlock,
	ModalSheet,
	PanelCard,
	PruneNumberFlow,
	StatusIndicator,
} from "../../shared-ui/primitives";

const TIER_META: Record<
	CleanupRiskTier,
	{ label: string; description: string; tone: "ok" | "warn" | "danger" }
> = {
	safe: {
		label: "Safe to Clean (Pre-Selected)",
		description:
			"Temporary thumbnails, closed browser caches, and system logs older than 7 days.",
		tone: "ok",
	},
	review: {
		label: "Review First (Optional)",
		description:
			"Unused system packages, developer build caches, crash reports, and Downloads untouched for 90+ days.",
		tone: "warn",
	},
	"high-friction": {
		label: "Permanent Deletion (Extra Confirmation)",
		description:
			"Permanently empties your desktop Trash or Prune Trash—cannot be undone.",
		tone: "danger",
	},
};

export function CleanerPanel() {
	const shell = useAppShell();
	const { openContextMenu } = useContextMenu();
	const [items, setItems] = useState<CleanupPreviewItem[]>([]);
	const [previewHash, setPreviewHash] = useState("");
	const [selectedIds, setSelectedIds] = useState<Set<CleanupTargetId>>(
		new Set(),
	);
	const [openTiers, setOpenTiers] = useState<string[]>(["safe"]);
	const [sheetOpen, setSheetOpen] = useState(false);
	const [highFrictionPhrase, setHighFrictionPhrase] = useState("");
	const [exdevConfirmRequired, setExdevConfirmRequired] = useState(false);
	const [applying, setApplying] = useState(false);

	const loadPreview = useCallback(async () => {
		const res = await rpc.request.getCleanupPreview();
		if (!res.ok) return;
		setItems(res.data.items);
		setPreviewHash(res.data.previewHash);
		const defaults = new Set<CleanupTargetId>();
		for (const item of res.data.items) {
			if (
				item.defaultChecked &&
				(item.estimatedBytes > 0 || item.itemCount > 0)
			) {
				defaults.add(item.id);
			}
		}
		setSelectedIds(defaults);
	}, []);

	useEffect(() => {
		void loadPreview();
		return subscribeJobUpdates((job) => {
			if (job.kind === "cleanup_preview" && job.status === "succeeded") {
				void loadPreview();
			}
			if (job.kind === "cleanup_apply" && job.status === "succeeded") {
				setSheetOpen(false);
				setHighFrictionPhrase("");
				setExdevConfirmRequired(false);
				void rpc.request.startCleanupPreview();
			}
		});
	}, [loadPreview]);

	const probing = shell.jobs.some(
		(j) =>
			j.kind === "cleanup_preview" &&
			(j.status === "running" || j.status === "queued"),
	);

	const handleRunPreview = useCallback(() => {
		void rpc.request.startCleanupPreview().then((res) => {
			if (!res.ok) shell.reportRpcError(res.error);
		});
	}, [shell]);

	const selectedItems = useMemo(
		() => items.filter((i) => selectedIds.has(i.id)),
		[items, selectedIds],
	);
	const totalSelectedBytes = selectedItems.reduce(
		(s, i) => s + i.estimatedBytes,
		0,
	);
	const hasHighFriction = selectedItems.some((i) => i.tier === "high-friction");

	const toggleTarget = (id: CleanupTargetId) => {
		setSelectedIds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const selectSafeDefaults = () => {
		const defaults = new Set<CleanupTargetId>();
		for (const item of items) {
			if (
				item.defaultChecked &&
				(item.estimatedBytes > 0 || item.itemCount > 0)
			) {
				defaults.add(item.id);
			}
		}
		setSelectedIds(defaults);
	};

	const setTierSelection = (tier: CleanupRiskTier, selected: boolean) => {
		const tierIds = items.filter((i) => i.tier === tier).map((i) => i.id);
		setSelectedIds((prev) => {
			const next = new Set(prev);
			for (const id of tierIds) {
				if (selected) next.add(id);
				else next.delete(id);
			}
			return next;
		});
	};

	const executeApply = async (confirmLargeCrossFs = false) => {
		if (applying) return;
		setApplying(true);
		try {
			const targetIds = [...selectedIds];
			const res = await rpc.request.startCleanupApply({
				targetIds,
				expectedHash: previewHash,
				confirmHighFriction: hasHighFriction
					? highFrictionPhrase.trim().toUpperCase() === "PURGE"
					: false,
				confirmLargeCrossFs,
			});
			if (res.ok) {
				setSheetOpen(false);
				setHighFrictionPhrase("");
				setExdevConfirmRequired(false);
				return;
			}
			const outcome = resolveApplyErrorOutcome(res.error);
			switch (outcome.kind) {
				case "preview-drifted":
					setSheetOpen(false);
					shell.pushAlert({
						tone: "warn",
						title: "Files Changed, Rescanning",
						message:
							"Files on disk changed since the last scan. Prune is updating the cleanup preview.",
					});
					handleRunPreview();
					return;
				case "confirm-large-cross-fs":
					setExdevConfirmRequired(true);
					return;
				case "low-space-snapshot-fallback":
				case "report":
					shell.reportRpcError(
						outcome.error,
						() => void executeApply(confirmLargeCrossFs),
					);
					return;
			}
		} finally {
			setApplying(false);
		}
	};

	const renderTierRows = (tier: CleanupRiskTier) => {
		const tierItems = items.filter((i) => i.tier === tier);
		if (tierItems.length === 0) {
			return (
				<p className="px-2 py-3 text-xs text-[var(--ink-muted)]">
					No items in this category.
				</p>
			);
		}
		return (
			<div className="space-y-1.5 pt-2">
				{tier === "high-friction" && (
					<div className="flex items-center gap-2 rounded-[var(--radius-control)] border border-[var(--signal-danger)]/40 bg-[var(--signal-danger-soft)] px-3 py-2 text-xs text-[var(--signal-danger)]">
						<AlertTriangle className="h-3.5 w-3.5 shrink-0" />
						<span>
							Items here are deleted permanently (not moved to Trash) and
							require extra confirmation.
						</span>
					</div>
				)}
				{tierItems.map((item) => {
					const checked = selectedIds.has(item.id);
					const copyablePaths =
						item.candidatePaths && item.candidatePaths.length > 0
							? item.candidatePaths
							: (item.inspector.paths ?? []);
					return (
						// biome-ignore lint/a11y/noStaticElementInteractions: cleanup row exposes select/inspect/copy context menu
						<div
							key={item.id}
							onContextMenu={(e) =>
								openContextMenu(
									e,
									[
										{
											id: `cl-item-toggle-${item.id}`,
											label: checked
												? `Deselect ${item.title}`
												: `Select ${item.title}`,
											icon: checked ? (
												<Square className="h-3.5 w-3.5" />
											) : (
												<CheckSquare className="h-3.5 w-3.5" />
											),
											onSelect: () => toggleTarget(item.id),
										},
										{
											id: `cl-item-inspect-${item.id}`,
											label: "Inspect Details & Paths",
											icon: <Info className="h-3.5 w-3.5" />,
											onSelect: () =>
												shell.inspectTarget({
													title: item.title,
													subtitle: item.description,
													riskBadge: item.tier,
													inspector: item.inspector,
												}),
										},
										...(copyablePaths.length > 0
											? [
													{
														id: `cl-item-copy-paths-${item.id}`,
														label: `Copy Paths (${copyablePaths.length})`,
														icon: <Copy className="h-3.5 w-3.5" />,
														onSelect: () => {
															void navigator.clipboard?.writeText(
																copyablePaths.join("\n"),
															);
														},
													},
												]
											: []),
									],
									{ ariaLabel: `${item.title} actions` },
								)
							}
							className="prune-row flex items-center justify-between gap-3 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-3 py-1.5 text-xs"
						>
							<div className="flex min-w-0 flex-1 items-start gap-2.5">
								<Checkbox
									checked={checked}
									onCheckedChange={() => toggleTarget(item.id)}
									aria-label={`Select ${item.title}`}
									className="mt-0.5"
								/>
								<button
									type="button"
									onClick={() =>
										shell.inspectTarget({
											title: item.title,
											subtitle: item.description,
											riskBadge: item.tier,
											inspector: item.inspector,
										})
									}
									className="min-w-0 flex-1 text-left cursor-pointer"
								>
									<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
										<span className="font-medium text-[var(--ink-primary)]">
											{item.title}
										</span>
										{item.requiresPrivilege && (
											<StatusIndicator tone="neutral" icon={<Lock />}>
												Needs Password
											</StatusIndicator>
										)}
										{item.warningBadge && (
											<StatusIndicator tone="warn" icon={<AlertTriangle />}>
												{item.warningBadge}
											</StatusIndicator>
										)}
									</div>
									<p className="mt-0.5 text-xs text-[var(--ink-muted)]">
										{item.description}
									</p>
								</button>
							</div>

							<div className="shrink-0 text-right tabular">
								<div className="font-mono text-xs font-semibold text-[var(--ink-primary)]">
									{formatBytes(item.estimatedBytes)}
								</div>
								<div className="text-xs text-[var(--ink-muted)]">
									{item.itemCount} item(s)
								</div>
							</div>
						</div>
					);
				})}
			</div>
		);
	};

	const CleanerIcon = NAV_ICON_BY_ID.cleaner;

	if (items.length === 0) {
		return (
			// biome-ignore lint/a11y/noStaticElementInteractions: cleaner empty state exposes scan and navigation menu
			<div
				onContextMenu={(e) =>
					openContextMenu(
						e,
						[
							{
								id: "cl-empty-scan",
								label: probing ? "Scanning..." : "Scan for Junk",
								icon: <RefreshCw className="h-3.5 w-3.5" />,
								disabled: probing,
								tone: "accent",
								onSelect: handleRunPreview,
							},
						],
						{ ariaLabel: "Cleaner page menu" },
					)
				}
			>
				<PanelCard
					scanning={probing}
					className="mx-auto mt-10 max-w-xl p-8 text-center"
				>
					<CleanerIcon className="mx-auto mb-3 h-7 w-7 text-[var(--accent-prune)] stroke-[1.5]" />
					<h1 className="text-base font-semibold text-[var(--ink-primary)]">
						Scan for Cleanable Files
					</h1>
					<p className="mt-2 text-xs text-[var(--ink-muted)] select-text">
						Prune safely calculates how much space you can free and checks if
						web browsers are open before anything is touched. Personal settings
						(<code className="font-mono">~/.config</code>), cookies, SSH keys,
						and active databases are never touched.
					</p>
					<Button
						className="mt-5"
						variant="primary"
						disabled={probing}
						onClick={handleRunPreview}
					>
						<RefreshCw className="h-3.5 w-3.5" />
						{probing ? "Scanning..." : "Scan for Junk"}
					</Button>
				</PanelCard>
			</div>
		);
	}

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: cleaner page exposes scan, selection, and review context menu
		<div
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						{
							id: "cl-page-scan",
							label: probing ? "Scanning..." : "Scan Again",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							disabled: probing,
							onSelect: handleRunPreview,
						},
						...(selectedItems.length > 0
							? [
									{
										id: "cl-page-review",
										label: `Review & Clean (${selectedItems.length})`,
										icon: <ShieldCheck className="h-3.5 w-3.5" />,
										disabled: probing,
										tone: "accent" as const,
										onSelect: () => {
											setExdevConfirmRequired(false);
											setHighFrictionPhrase("");
											setSheetOpen(true);
										},
									},
								]
							: []),
						{
							id: "cl-page-safe-defaults",
							label: "Select Safe Defaults",
							icon: <CheckSquare className="h-3.5 w-3.5" />,
							onSelect: selectSafeDefaults,
						},
						...(selectedIds.size > 0
							? [
									{
										id: "cl-page-deselect-all",
										label: "Deselect All Items",
										icon: <Square className="h-3.5 w-3.5" />,
										onSelect: () => setSelectedIds(new Set()),
									},
								]
							: []),
					],
					{ ariaLabel: "Cleaner page menu" },
				)
			}
			className="space-y-4"
		>
			{/* Sticky Rollup Summary Header */}
			<PanelCard
				scanning={probing}
				className="sticky top-0 z-[var(--z-sticky)] flex flex-wrap items-center justify-between gap-3"
			>
				<div>
					<div className="flex items-center gap-2.5">
						<h1 className="text-sm font-semibold text-[var(--ink-primary)]">
							Cleanup Summary
						</h1>
						<span className="text-xs text-[var(--ink-muted)] tabular">
							{selectedItems.length} of {items.length} selected
						</span>
					</div>
					<div className="mt-1 flex items-center gap-2 text-xs text-[var(--ink-muted)] tabular">
						<span>Space to free:</span>
						<strong className="font-mono text-[var(--accent-prune)]">
							<PruneNumberFlow
								value={Number((totalSelectedBytes / (1024 * 1024)).toFixed(1))}
								reducedMotion={shell.settings?.reducedMotion}
							/>{" "}
							MB
						</strong>
						<span className="font-mono text-xs text-[var(--ink-muted)]">
							Scan ID: {previewHash.slice(0, 8)}
						</span>
					</div>
				</div>

				<div className="flex items-center gap-2">
					<Button
						size="sm"
						variant="secondary"
						disabled={probing}
						onClick={handleRunPreview}
					>
						<RefreshCw className="h-3.5 w-3.5" />
						{probing ? "Scanning..." : "Scan Again"}
					</Button>
					<Button
						size="sm"
						variant="primary"
						disabled={selectedItems.length === 0 || probing}
						onClick={() => {
							setExdevConfirmRequired(false);
							setHighFrictionPhrase("");
							setSheetOpen(true);
						}}
					>
						<ShieldCheck className="h-3.5 w-3.5" />
						Review &amp; Clean ({selectedItems.length})
					</Button>
				</div>
			</PanelCard>

			{/* 3-Tier Accordion Table */}
			<Accordion
				type="multiple"
				value={openTiers}
				onValueChange={setOpenTiers}
				className="space-y-3"
			>
				{(["safe", "review", "high-friction"] as CleanupRiskTier[]).map(
					(tier) => {
						const meta = TIER_META[tier];
						const tierItems = items.filter((i) => i.tier === tier);
						const tierBytes = tierItems.reduce(
							(s, i) => s + i.estimatedBytes,
							0,
						);
						return (
							<AccordionItem
								key={tier}
								value={tier}
								className="rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-4"
							>
								<AccordionTrigger
									onContextMenu={(e) => {
										openContextMenu(
											e,
											[
												{
													id: `cl-tier-select-all-${tier}`,
													label: "Select All in Category",
													icon: <CheckSquare className="h-3.5 w-3.5" />,
													disabled: tierItems.length === 0,
													onSelect: () => setTierSelection(tier, true),
												},
												{
													id: `cl-tier-clear-${tier}`,
													label: "Deselect All in Category",
													icon: <Square className="h-3.5 w-3.5" />,
													disabled: tierItems.length === 0,
													onSelect: () => setTierSelection(tier, false),
												},
											],
											{ ariaLabel: `${meta.label} category actions` },
										);
									}}
								>
									<div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5 pr-3">
										<StatusIndicator tone={meta.tone} className="font-semibold">
											{meta.label}
										</StatusIndicator>
										<span className="text-xs text-[var(--ink-muted)]">
											{meta.description}
										</span>
									</div>
									<span className="mr-2 shrink-0 tabular font-mono text-xs text-[var(--ink-primary)]">
										{formatBytes(tierBytes)}
									</span>
								</AccordionTrigger>
								<AccordionContent className="pb-3">
									{renderTierRows(tier)}
								</AccordionContent>
							</AccordionItem>
						);
					},
				)}
			</Accordion>

			{/* Unified Dry-Run Preview & Confirmation Modal */}
			<ModalSheet
				open={sheetOpen}
				onOpenChange={setSheetOpen}
				busy={applying}
				tone={hasHighFriction ? "danger" : "default"}
				title="Confirm Cleanup"
				description="If any selected items require admin permission, Prune asks for your password first. Cancelling leaves all files untouched."
				footer={
					<>
						<Button
							variant="secondary"
							disabled={applying}
							onClick={() => setSheetOpen(false)}
						>
							Back
						</Button>
						{exdevConfirmRequired ? (
							<Button
								variant="danger"
								disabled={applying}
								onClick={() => void executeApply(true)}
							>
								{applying
									? "Cleaning..."
									: "Confirm Large Move (>1 GB) & Clean"}
							</Button>
						) : (
							<Button
								variant={hasHighFriction ? "danger" : "primary"}
								disabled={
									applying ||
									(hasHighFriction &&
										highFrictionPhrase.trim().toUpperCase() !== "PURGE")
								}
								onClick={() => void executeApply(false)}
							>
								{applying
									? "Cleaning..."
									: `Clean Selected (${formatBytes(totalSelectedBytes)})`}
							</Button>
						)}
					</>
				}
			>
				<div className="space-y-3 text-xs">
					<div className="divide-y divide-[var(--border-subtle)] rounded-[var(--radius-card)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)]">
						{selectedItems.map((item) => (
							<div
								key={item.id}
								className="prune-row flex items-center justify-between gap-3 px-3 py-2"
							>
								<div className="flex min-w-0 items-center gap-2">
									<span className="truncate font-medium text-[var(--ink-primary)]">
										{item.title}
									</span>
									{item.requiresPrivilege && (
										<span className="inline-flex shrink-0 items-center gap-1 text-[11px] text-[var(--ink-muted)]">
											<Lock className="h-3 w-3" aria-hidden="true" />
											Admin
										</span>
									)}
								</div>
								<span className="tabular shrink-0 font-mono text-[var(--ink-muted)]">
									{formatBytes(item.estimatedBytes)}
								</span>
							</div>
						))}
						<div className="flex items-center justify-between gap-3 px-3 py-2 font-medium text-[var(--ink-primary)]">
							<span>
								Total ({selectedItems.length}{" "}
								{selectedItems.length === 1 ? "item" : "items"})
							</span>
							<span className="tabular font-mono text-[var(--accent-prune)]">
								{formatBytes(totalSelectedBytes)}
							</span>
						</div>
					</div>

					<details className="group rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)]/50">
						<summary className="cursor-pointer select-none px-3 py-2 text-xs font-medium text-[var(--ink-muted)] transition-colors hover:text-[var(--ink-primary)]">
							Command details
						</summary>
						<div className="border-t border-[var(--border-subtle)] p-2.5">
							<KiboCodeBlock
								label="Items & Commands"
								lines={selectedItems.map(
									(i) =>
										`${i.id}: ${i.inspector.argv?.join(" ") ?? `${i.candidatePaths?.length ?? 0} user path(s)`}`,
								)}
							/>
						</div>
					</details>

					{exdevConfirmRequired && (
						<div className="flex items-start gap-2.5 rounded-[var(--radius-control)] border border-[var(--signal-warn)]/40 bg-[var(--signal-warn-soft)] p-3 text-xs select-text">
							<AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[var(--signal-warn)]" />
							<div>
								<div className="font-medium text-[var(--ink-primary)]">
									Moving Over 1 GB Across Drives
								</div>
								<p className="mt-0.5 text-[var(--ink-muted)]">
									Old Downloads (&gt;1 GB) are on a different drive or partition
									than Prune Trash and will be copied safely before removal.
								</p>
							</div>
						</div>
					)}

					{hasHighFriction && (
						<div className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--signal-danger)]/40 bg-[var(--signal-danger-soft)] p-3">
							<div className="flex items-center gap-1.5 font-semibold text-[var(--signal-danger)]">
								<AlertTriangle className="h-4 w-4 shrink-0" />
								<span>Permanent Deletion Confirmation</span>
							</div>
							<p
								id="cleaner-purge-help"
								className="text-xs text-[var(--ink-primary)] select-text"
							>
								Type <code className="font-mono font-bold">PURGE</code> below to
								permanently delete the selected Trash items. This cannot be
								undone.
							</p>
							<div className="space-y-1">
								<label
									htmlFor="cleaner-purge-confirm"
									className="block text-xs font-medium text-[var(--ink-primary)]"
								>
									Confirmation phrase
								</label>
								<Input
									id="cleaner-purge-confirm"
									type="text"
									autoComplete="off"
									spellCheck={false}
									aria-describedby="cleaner-purge-help"
									value={highFrictionPhrase}
									onChange={(e) => setHighFrictionPhrase(e.target.value)}
									placeholder="Type PURGE"
									className="font-mono"
								/>
							</div>
						</div>
					)}
				</div>
			</ModalSheet>
		</div>
	);
}
