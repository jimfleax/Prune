import {
	AlertTriangle,
	BatteryWarning,
	Camera,
	CheckSquare,
	Copy,
	Info,
	RefreshCw,
	ShieldCheck,
	Square,
	WifiOff,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PackageManagerId } from "#shared/schemas/system.ts";
import type {
	UpdatePackageItem,
	UpdateSummary,
} from "#shared/schemas/updates.ts";
import { rpc, subscribeJobUpdates } from "../../rpc-client";
import { useAppShell } from "../../shared-ui/AppContext";
import { useContextMenu } from "../../shared-ui/ContextMenu";
import { formatBytes, formatTimestamp } from "../../shared-ui/format";
import { NAV_ICON_BY_ID } from "../../shared-ui/nav-items";
import {
	Button,
	Checkbox,
	KiboCodeBlock,
	ModalSheet,
	PanelCard,
	PruneNumberFlow,
	StatusIndicator,
	Switch,
	Tabs,
	TabsList,
	TabsTrigger,
} from "../../shared-ui/primitives";

type SourceTab = "system" | "flatpak" | "best-effort";

export function UpdatesPanel() {
	const shell = useAppShell();
	const { openContextMenu } = useContextMenu();
	const [summary, setSummary] = useState<UpdateSummary | null>(null);
	const [sourceTab, setSourceTab] = useState<SourceTab>("system");
	const [selectedFlatpakRefs, setSelectedFlatpakRefs] = useState<Set<string>>(
		new Set(),
	);
	const [previewOpen, setPreviewOpen] = useState(false);
	const [createSnapshot, setCreateSnapshot] = useState(
		shell.settings?.snapshotsDefaultOn ?? true,
	);
	const [allowBattery, setAllowBattery] = useState(false);
	const [allowWithoutSnapshot, setAllowWithoutSnapshot] = useState(false);
	const [applying, setApplying] = useState(false);

	useEffect(() => {
		if (shell.settings) {
			setCreateSnapshot(shell.settings.snapshotsDefaultOn);
		}
	}, [shell.settings]);

	const loadSummary = useCallback(async () => {
		const res = await rpc.request.getUpdatesSummary();
		if (res.ok && res.data) {
			setSummary(res.data);
			const fpRefs = res.data.items
				.filter((i) => i.source === "flatpak")
				.map((i) => i.name);
			setSelectedFlatpakRefs(new Set(fpRefs));
		}
	}, []);

	useEffect(() => {
		void loadSummary();
		return subscribeJobUpdates((job) => {
			if (job.domain === "updates" && job.status === "succeeded") {
				void loadSummary();
			}
		});
	}, [loadSummary]);

	const checking = shell.jobs.some(
		(j) =>
			j.kind === "update_check" &&
			(j.status === "running" || j.status === "queued"),
	);

	const handleCheck = (refresh = false) => {
		void rpc.request.startUpdateCheck({ refresh }).then((res) => {
			if (!res.ok) shell.reportRpcError(res.error);
		});
	};

	const nativeMgr = shell.capabilities?.packageManagers.find(
		(m) => m === "dnf" || m === "apt" || m === "pacman",
	);

	const filteredItems = useMemo(() => {
		const all = summary?.items ?? [];
		if (sourceTab === "system") {
			return all.filter(
				(i) =>
					i.source === "dnf" || i.source === "apt" || i.source === "pacman",
			);
		}
		if (sourceTab === "flatpak") {
			return all.filter((i) => i.source === "flatpak");
		}
		return all.filter((i) => i.source === "zypper" || i.source === "snap");
	}, [summary, sourceTab]);

	const activeSource: PackageManagerId | undefined =
		sourceTab === "flatpak" ? "flatpak" : nativeMgr;
	const activeItems: UpdatePackageItem[] = useMemo(() => {
		if (sourceTab === "flatpak") {
			return filteredItems.filter((i) => selectedFlatpakRefs.has(i.name));
		}
		return filteredItems;
	}, [filteredItems, sourceTab, selectedFlatpakRefs]);

	const activeDigest = activeSource
		? summary?.previewDigestBySource?.[activeSource]
		: undefined;

	const openPreviewSheet = () => {
		setAllowBattery(false);
		setAllowWithoutSnapshot(false);
		setPreviewOpen(true);
	};

	const handleApply = async () => {
		if (!activeSource || applying) return;
		setApplying(true);
		try {
			const res = await rpc.request.startUpdateApply({
				source: activeSource,
				createSnapshot:
					sourceTab === "system" && summary?.snapshotConfigured
						? createSnapshot
						: false,
				allowWithoutSnapshot,
				allowBattery,
				expectedCount: filteredItems.length,
				previewDigest: activeDigest,
				appIds: sourceTab === "flatpak" ? [...selectedFlatpakRefs] : undefined,
			});
			if (res.ok) {
				setPreviewOpen(false);
				return;
			}
			if (res.error.code === "PreviewDrifted") {
				setPreviewOpen(false);
				shell.pushAlert({
					tone: "warn",
					title: "Update List Changed, Refreshing",
					message:
						"Available updates changed since your last check. Refreshing the list.",
				});
				handleCheck(false);
				return;
			}
			if (res.error.code === "LowSpace") {
				setAllowWithoutSnapshot(true);
			}
			shell.reportRpcError(res.error);
		} finally {
			setApplying(false);
		}
	};

	const bestEffortCli = filteredItems.some((i) => i.source === "zypper")
		? "sudo zypper update"
		: filteredItems.some((i) => i.source === "snap")
			? "sudo snap refresh"
			: "sudo zypper update # or sudo snap refresh";

	const UpdatesIcon = NAV_ICON_BY_ID.updates;
	const CleanerIcon = NAV_ICON_BY_ID.cleaner;

	const copyText = (text: string) => {
		void navigator.clipboard?.writeText(text).catch(() => {});
	};

	const canApplyUpdates =
		filteredItems.length > 0 &&
		Boolean(activeSource) &&
		activeItems.length > 0 &&
		!(sourceTab === "system" && Boolean(shell.capabilities?.isImmutableOs));

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: updates page exposes check, source tab, and apply context menu
		<div
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						{
							id: "upd-page-quick-check",
							label: checking ? "Checking Updates..." : "Quick Check",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							disabled: checking,
							onSelect: () => handleCheck(false),
						},
						{
							id: "upd-page-online-check",
							label: "Check Online",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							disabled: checking || !shell.networkOnline,
							onSelect: () => handleCheck(true),
						},
						...(canApplyUpdates
							? [
									{
										id: "upd-page-apply",
										label: `Review & Apply (${activeItems.length})`,
										icon: <ShieldCheck className="h-3.5 w-3.5" />,
										tone: "accent" as const,
										onSelect: openPreviewSheet,
									},
								]
							: []),
						{ type: "separator", id: "upd-page-sep-src" },
						{
							id: "upd-page-src-system",
							label: `Source: System (${nativeMgr ?? "none"})`,
							checked: sourceTab === "system",
							onSelect: () => setSourceTab("system"),
						},
						{
							id: "upd-page-src-flatpak",
							label: "Source: Flatpak Apps",
							checked: sourceTab === "flatpak",
							onSelect: () => setSourceTab("flatpak"),
						},
						{
							id: "upd-page-src-best-effort",
							label: "Source: Other Sources (View Only)",
							checked: sourceTab === "best-effort",
							onSelect: () => setSourceTab("best-effort"),
						},
						...(sourceTab === "flatpak" && filteredItems.length > 0
							? [
									{ type: "separator" as const, id: "upd-page-sep-fp" },
									{
										id: "upd-page-fp-select-all",
										label: "Select All Flatpak Updates",
										icon: <CheckSquare className="h-3.5 w-3.5" />,
										onSelect: () =>
											setSelectedFlatpakRefs(
												new Set(filteredItems.map((i) => i.name)),
											),
									},
									{
										id: "upd-page-fp-clear",
										label: "Deselect All Flatpak Updates",
										icon: <Square className="h-3.5 w-3.5" />,
										disabled: selectedFlatpakRefs.size === 0,
										onSelect: () => setSelectedFlatpakRefs(new Set()),
									},
								]
							: []),
						...((summary?.orphanCount ?? 0) > 0
							? [
									{ type: "separator" as const, id: "upd-page-sep-orphans" },
									{
										id: "upd-page-orphans",
										label: `View ${summary?.orphanCount} Unused Packages in Cleaner`,
										icon: <CleanerIcon className="h-3.5 w-3.5" />,
										onSelect: () => shell.navigate("cleaner"),
									},
								]
							: []),
					],
					{ ariaLabel: "Updates page menu", includeGlobal: true },
				)
			}
			className="space-y-4"
		>
			{/* Top Bar: Source Tabs + Snapshot Pill + Orphan Cross-Link */}
			<PanelCard
				scanning={checking}
				className="flex flex-wrap items-center justify-between gap-3"
			>
				<div className="flex flex-wrap items-center gap-2.5">
					<Tabs
						value={sourceTab}
						onValueChange={(v) => setSourceTab(v as SourceTab)}
					>
						<TabsList>
							<TabsTrigger value="system">
								System ({nativeMgr ?? "none"})
							</TabsTrigger>
							<TabsTrigger value="flatpak">Flatpak Apps</TabsTrigger>
							<TabsTrigger value="best-effort">
								Other Sources (View Only)
							</TabsTrigger>
						</TabsList>
					</Tabs>

					{summary?.snapshotConfigured ? (
						<StatusIndicator tone="ok" icon={<Camera />}>
							{shell.capabilities?.snapshotTools.join(" + ")}
							{shell.capabilities?.snapperConfig
								? ` (${shell.capabilities.snapperConfig})`
								: ""}
						</StatusIndicator>
					) : (
						<span className="text-xs text-[var(--ink-muted)]">
							No Restore Snapshots
						</span>
					)}

					{(summary?.orphanCount ?? 0) > 0 && (
						<Button
							size="sm"
							variant="outline"
							onClick={() => shell.navigate("cleaner")}
						>
							{summary?.orphanCount} Unused Packages in Cleaner
						</Button>
					)}
				</div>

				<div className="flex items-center gap-2">
					<Button
						size="sm"
						variant="secondary"
						disabled={checking}
						onClick={() => handleCheck(false)}
					>
						<RefreshCw className="h-3.5 w-3.5" />
						Quick Check
					</Button>
					<Button
						size="sm"
						variant="primary"
						disabled={checking || !shell.networkOnline}
						onClick={() => handleCheck(true)}
					>
						<RefreshCw className="h-3.5 w-3.5" />
						Check Online
					</Button>
				</div>
			</PanelCard>

			{summary?.isOfflineFallback && (
				<div className="flex items-center gap-2 rounded-[var(--radius-card)] border border-[var(--signal-warn)]/40 bg-[var(--signal-warn-soft)] px-4 py-2 text-xs">
					<WifiOff className="h-4 w-4 shrink-0 text-[var(--signal-warn)]" />
					<span>
						Offline: showing last saved update list from{" "}
						{formatTimestamp(summary.lastCheckedAt)}.
					</span>
				</div>
			)}

			{!summary ? (
				<PanelCard className="p-8 text-center">
					<UpdatesIcon className="mx-auto mb-3 h-7 w-7 text-[var(--accent-prune)] stroke-[1.5]" />
					<p className="text-xs text-[var(--ink-muted)]">
						No update check has been run yet. Prune safely checks for available
						updates without changing your system (on Arch/pacman it uses{" "}
						<code className="font-mono">checkupdates</code>).
					</p>
					<Button
						className="mt-4"
						variant="primary"
						onClick={() => handleCheck(false)}
					>
						Check Updates
					</Button>
				</PanelCard>
			) : sourceTab === "best-effort" ? (
				<PanelCard className="space-y-3">
					<div className="text-xs text-[var(--ink-muted)] select-text">
						Zypper and Snap updates are view-only here. Copy and run this
						command in your terminal to update them:
					</div>
					<KiboCodeBlock label="Terminal Command" lines={[bestEffortCli]} />
					<div className="text-xs text-[var(--ink-muted)]">
						{filteredItems.length} update(s) listed from Zypper/Snap.
					</div>
					{filteredItems.length > 0 && (
						<div className="max-h-60 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-2">
							<div className="space-y-1">
								{filteredItems.map((pkg) => (
									// biome-ignore lint/a11y/noStaticElementInteractions: best-effort package row exposes copy context menu
									<div
										key={`${pkg.source}:${pkg.name}`}
										onContextMenu={(e) =>
											openContextMenu(
												e,
												[
													{
														id: `upd-be-copy-cmd-${pkg.name}`,
														label: `Copy Command (${bestEffortCli})`,
														icon: <Copy className="h-3.5 w-3.5" />,
														onSelect: () => copyText(bestEffortCli),
													},
													{
														id: `upd-be-copy-pkg-${pkg.name}`,
														label: "Copy Package & Version",
														icon: <Copy className="h-3.5 w-3.5" />,
														onSelect: () =>
															copyText(
																`${pkg.name}: ${pkg.currentVersion} -> ${pkg.newVersion}`,
															),
													},
												],
												{ ariaLabel: `${pkg.name} update info` },
											)
										}
										className="flex flex-wrap items-center justify-between gap-2 px-2 py-1 text-xs"
									>
										<span className="font-medium text-[var(--ink-primary)] select-text">
											{pkg.name}
										</span>
										<span className="font-mono text-[var(--ink-muted)] select-text">
											{pkg.source}: {pkg.currentVersion} → {pkg.newVersion}
										</span>
									</div>
								))}
							</div>
						</div>
					)}
				</PanelCard>
			) : (
				<PanelCard className="space-y-3">
					<div className="flex flex-wrap items-center justify-between gap-2 text-xs">
						<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[var(--ink-muted)]">
							<span>
								Last checked: {formatTimestamp(summary.lastCheckedAt)}
							</span>
							<span>
								<strong className="tabular text-[var(--ink-primary)]">
									<PruneNumberFlow
										value={filteredItems.length}
										reducedMotion={shell.settings?.reducedMotion}
									/>
								</strong>{" "}
								update(s) available
							</span>
						</div>
						{sourceTab === "system" && filteredItems.length > 0 && (
							<span className="text-xs text-[var(--ink-muted)]">
								Full system update (all packages updated together safely)
							</span>
						)}
					</div>

					{filteredItems.length === 0 ? (
						<p className="py-6 text-center text-xs text-[var(--ink-muted)]">
							Everything is up to date for this source.
						</p>
					) : (
						<div className="max-h-[420px] overflow-y-auto">
							<table className="w-full text-left text-xs tabular">
								<thead className="sticky top-0 z-10 bg-[var(--surface-panel)]">
									<tr className="prune-row border-b border-[var(--border-subtle)] text-xs text-[var(--ink-muted)]">
										{sourceTab === "flatpak" && (
											<th className="w-8 py-1.5 pr-2">
												<Checkbox
													aria-label="Select all Flatpak updates"
													checked={
														filteredItems.length > 0 &&
														filteredItems.every((i) =>
															selectedFlatpakRefs.has(i.name),
														)
													}
													onCheckedChange={(checked) => {
														if (checked) {
															setSelectedFlatpakRefs(
																new Set(filteredItems.map((i) => i.name)),
															);
														} else {
															setSelectedFlatpakRefs(new Set());
														}
													}}
												/>
											</th>
										)}
										<th className="py-1.5 pr-3">Name</th>
										<th className="py-1.5 pr-3">Version Change</th>
										<th className="py-1.5 pr-3">Category</th>
										<th className="py-1.5 text-right">Size</th>
									</tr>
								</thead>
								<tbody>
									{filteredItems.map((pkg) => (
										<tr
											key={`${pkg.source}:${pkg.name}:${pkg.branch ?? ""}`}
											onContextMenu={(e) => {
												const isFlatpakSelected = selectedFlatpakRefs.has(
													pkg.name,
												);
												openContextMenu(
													e,
													[
														{
															id: `upd-pkg-inspect-${pkg.name}`,
															label: "Inspect Package Details",
															icon: <Info className="h-3.5 w-3.5" />,
															onSelect: () =>
																shell.inspectTarget({
																	title: pkg.name,
																	subtitle: `${pkg.source}: ${pkg.currentVersion} -> ${pkg.newVersion}`,
																	inspector: {
																		paths: [pkg.name],
																		accountingBasis: "repo-reported",
																		timestamp: summary.lastCheckedAt,
																	},
																}),
														},
														...(sourceTab === "flatpak"
															? [
																	{
																		id: `upd-pkg-toggle-${pkg.name}`,
																		label: isFlatpakSelected
																			? `Deselect ${pkg.name}`
																			: `Select ${pkg.name}`,
																		icon: isFlatpakSelected ? (
																			<Square className="h-3.5 w-3.5" />
																		) : (
																			<CheckSquare className="h-3.5 w-3.5" />
																		),
																		onSelect: () =>
																			setSelectedFlatpakRefs((prev) => {
																				const next = new Set(prev);
																				if (isFlatpakSelected)
																					next.delete(pkg.name);
																				else next.add(pkg.name);
																				return next;
																			}),
																	},
																]
															: []),
														{
															id: `upd-pkg-copy-name-${pkg.name}`,
															label: "Copy Package Name",
															icon: <Copy className="h-3.5 w-3.5" />,
															onSelect: () => copyText(pkg.name),
														},
														{
															id: `upd-pkg-copy-ver-${pkg.name}`,
															label: "Copy Version Change",
															icon: <Copy className="h-3.5 w-3.5" />,
															onSelect: () =>
																copyText(
																	`${pkg.name}: ${pkg.currentVersion} -> ${pkg.newVersion}`,
																),
														},
													],
													{ ariaLabel: `${pkg.name} actions` },
												);
											}}
											className="prune-row border-b border-[var(--border-subtle)]/60 hover:bg-[var(--surface-hover)]"
										>
											{sourceTab === "flatpak" && (
												<td className="py-2 pr-2">
													<Checkbox
														aria-label={`Select ${pkg.name}`}
														checked={selectedFlatpakRefs.has(pkg.name)}
														onCheckedChange={(checked) =>
															setSelectedFlatpakRefs((prev) => {
																const next = new Set(prev);
																if (checked) next.add(pkg.name);
																else next.delete(pkg.name);
																return next;
															})
														}
													/>
												</td>
											)}
											<td className="py-2 pr-3 font-medium text-[var(--ink-primary)]">
												<button
													type="button"
													onClick={() =>
														shell.inspectTarget({
															title: pkg.name,
															subtitle: `${pkg.source}: ${pkg.currentVersion} -> ${pkg.newVersion}`,
															inspector: {
																paths: [pkg.name],
																accountingBasis: "repo-reported",
																timestamp: summary.lastCheckedAt,
															},
														})
													}
													className="text-left hover:text-[var(--accent-prune)] cursor-pointer"
												>
													{pkg.name}
													{pkg.arch && (
														<span className="ml-1 font-mono text-xs text-[var(--ink-muted)]">
															.{pkg.arch}
														</span>
													)}
												</button>
											</td>
											<td className="py-1.5 pr-3 font-mono text-xs text-[var(--ink-muted)] select-text">
												{pkg.currentVersion} → {pkg.newVersion}
											</td>
											<td className="py-2 pr-3">
												<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
													{pkg.tags.map((t) => (
														<StatusIndicator
															key={t}
															tone={
																t === "security"
																	? "danger"
																	: t === "kernel"
																		? "warn"
																		: "info"
															}
														>
															{t}
														</StatusIndicator>
													))}
												</div>
											</td>
											<td className="py-2 text-right font-mono text-[var(--ink-muted)]">
												{pkg.downloadBytes
													? formatBytes(pkg.downloadBytes)
													: "—"}
											</td>
										</tr>
									))}
								</tbody>
							</table>
						</div>
					)}

					{/* Sticky Bottom Action Bar */}
					{filteredItems.length > 0 && activeSource && (
						<div className="sticky bottom-0 flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--surface-panel)] pt-3">
							<span className="text-xs text-[var(--ink-muted)]">
								{sourceTab === "system" && shell.capabilities?.isImmutableOs
									? "System package updates are disabled because your OS is read-only."
									: `Ready to install ${activeItems.length} ${activeSource} update(s).`}
							</span>
							<Button
								variant="primary"
								disabled={
									activeItems.length === 0 ||
									(sourceTab === "system" &&
										Boolean(shell.capabilities?.isImmutableOs))
								}
								onClick={openPreviewSheet}
							>
								<ShieldCheck className="h-3.5 w-3.5" />
								Review &amp; Apply ({activeItems.length})
							</Button>
						</div>
					)}
				</PanelCard>
			)}

			{/* Dry-Run Preview Sheet w/ Pre-Flight & Snapshot/Battery Overrides */}
			<ModalSheet
				open={previewOpen}
				onOpenChange={setPreviewOpen}
				title={`Confirm ${activeSource ?? ""} Updates`}
				description="Prune verifies the exact list of updates before starting and locks other changes until installation finishes."
				footer={
					<>
						<Button
							variant="secondary"
							disabled={applying}
							onClick={() => setPreviewOpen(false)}
						>
							Cancel
						</Button>
						<Button
							variant="primary"
							disabled={
								applying || Boolean(summary?.batteryLow && !allowBattery)
							}
							onClick={() => void handleApply()}
						>
							{applying
								? "Starting Update..."
								: `Authorize & Update (${activeItems.length})`}
						</Button>
					</>
				}
			>
				<div className="space-y-3 text-xs">
					{sourceTab === "system" && (
						<div className="flex items-center justify-between gap-4 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-3">
							<div className="min-w-0">
								<label
									htmlFor="updates-create-snapshot"
									className="block cursor-pointer font-medium text-[var(--ink-primary)]"
								>
									Create Restore Snapshot
								</label>
								<div className="text-xs text-[var(--ink-muted)]">
									{summary?.snapshotConfigured
										? `Automatically saves a ${shell.capabilities?.snapshotTools[0]} restore point before and after updating.`
										: "No snapshot tool (Snapper/Timeshift) is set up — updates won't create an automatic restore point."}
								</div>
							</div>
							{summary?.snapshotConfigured && (
								<Switch
									id="updates-create-snapshot"
									checked={createSnapshot}
									onCheckedChange={setCreateSnapshot}
								/>
							)}
						</div>
					)}

					{summary?.batteryLow && (
						<div className="rounded-[var(--radius-control)] border border-[var(--signal-warn)]/50 bg-[var(--signal-warn-soft)] p-3 space-y-2">
							<div className="flex items-center gap-1.5 font-medium text-[var(--signal-warn)]">
								<BatteryWarning className="h-4 w-4" />
								<span>Battery Is Low (Under 30%)</span>
							</div>
							<div className="flex items-center gap-2">
								<Checkbox
									id="allow-battery-override"
									checked={allowBattery}
									onCheckedChange={(c) => setAllowBattery(Boolean(c))}
								/>
								<label
									htmlFor="allow-battery-override"
									className="cursor-pointer"
								>
									Install updates on low battery anyway
								</label>
							</div>
						</div>
					)}

					{allowWithoutSnapshot && (
						<div className="rounded-[var(--radius-control)] border border-[var(--signal-warn)]/50 bg-[var(--signal-warn-soft)] p-3 space-y-1.5">
							<div className="flex items-center gap-1.5 font-medium text-[var(--signal-warn)]">
								<AlertTriangle className="h-4 w-4" />
								<span>Low Disk Space for Snapshot (Under 5 GB)</span>
							</div>
							<p className="text-xs">
								There isn&apos;t enough free space for a restore snapshot.
								Clicking update again will continue without creating one.
							</p>
						</div>
					)}

					<KiboCodeBlock
						label="Update Verification Details"
						lines={[
							`action: pkg_upgrade (manager=${activeSource})`,
							`expected_count: ${filteredItems.length}`,
							`preview_digest: ${activeDigest ?? "none"}`,
						]}
					/>
				</div>
			</ModalSheet>
		</div>
	);
}
