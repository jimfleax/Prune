import {
	Copy,
	Database,
	Download,
	Moon,
	Palette,
	RefreshCw,
	Shield,
	Sun,
} from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type {
	DatabaseMaintenanceStats,
	DiagnosticsExportResult,
} from "#shared/schemas/system.ts";
import { rpc } from "../../rpc-client";
import { useAppShell } from "../../shared-ui/AppContext";
import { useContextMenu } from "../../shared-ui/ContextMenu";
import { formatBytes } from "../../shared-ui/format";
import { NAV_ICON_BY_ID } from "../../shared-ui/nav-items";
import {
	Button,
	PanelCard,
	PreferenceGroup,
	PreferenceRow,
	RadioCards,
	SegmentedControl,
	Switch,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
} from "../../shared-ui/primitives";
import {
	DensitySkeletonPreview,
	MotionBallPreview,
	ThemeSkeletonPreview,
} from "./SettingsPreviews";
import {
	getDatabaseActionDescriptors,
	PRIVILEGE_TIMEOUT_OPTIONS,
	REDUCED_MOTION_OPTIONS,
	resolveSettingsTab,
	SETTINGS_TABS,
	type SettingsTabId,
	TRASH_PURGE_OPTIONS,
} from "./settings-meta";

const TAB_ICONS: Record<SettingsTabId, React.ReactNode> = {
	appearance: <Palette className="h-3.5 w-3.5" />,
	security: <Shield className="h-3.5 w-3.5" />,
	data: <Database className="h-3.5 w-3.5" />,
};

export function SettingsPanel() {
	const shell = useAppShell();
	const { openContextMenu } = useContextMenu();
	const s = shell.settings;
	const [activeTab, setActiveTab] = useState<SettingsTabId>("appearance");
	const [dbStats, setDbStats] = useState<DatabaseMaintenanceStats | null>(null);
	const [dbStatsError, setDbStatsError] = useState<string | null>(null);
	const [exportResult, setExportResult] =
		useState<DiagnosticsExportResult | null>(null);
	const [compacting, setCompacting] = useState(false);

	const loadDbStats = useCallback(async () => {
		setDbStatsError(null);
		const res = await rpc.request.getDatabaseMaintenanceStats();
		if (res.ok) {
			setDbStats(res.data);
		} else {
			setDbStatsError(res.error.message);
		}
	}, []);

	useEffect(() => {
		void loadDbStats();
	}, [loadDbStats]);

	if (!s) {
		return (
			<div className="mx-auto max-w-3xl">
				<PanelCard className="p-6 text-xs text-[var(--ink-muted)]">
					Loading settings...
				</PanelCard>
			</div>
		);
	}

	const handleCompact = async () => {
		setCompacting(true);
		const res = await rpc.request.compactDatabase();
		setCompacting(false);
		if (res.ok) setDbStats(res.data);
		else shell.reportRpcError(res.error);
	};

	const handleExportDiagnostics = async () => {
		const res = await rpc.request.exportDiagnostics();
		if (res.ok) setExportResult(res.data);
		else shell.reportRpcError(res.error);
	};

	const SettingsIcon = NAV_ICON_BY_ID.settings;
	const dbUi = getDatabaseActionDescriptors({
		dbStats,
		dbStatsError,
		compacting,
		exportResult,
	});

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: settings page exposes category, theme, density, and diagnostics context menu
		<div
			onContextMenu={(e) =>
				openContextMenu(
					e,
					[
						...SETTINGS_TABS.map((tab) => ({
							id: `set-tab-${tab.id}`,
							label: `Section: ${tab.label}`,
							icon: TAB_ICONS[tab.id],
							checked: activeTab === tab.id,
							onSelect: () => setActiveTab(tab.id),
						})),
						{ type: "separator", id: "set-sep-theme" },
						{
							id: "set-theme-toggle",
							label:
								s.theme === "dark"
									? "Switch to Light Theme"
									: "Switch to Dark Theme",
							icon:
								s.theme === "dark" ? (
									<Sun className="h-3.5 w-3.5" />
								) : (
									<Moon className="h-3.5 w-3.5" />
								),
							onSelect: () =>
								void shell.updateSettings({
									theme: s.theme === "dark" ? "light" : "dark",
								}),
						},
						{
							id: "set-density-toggle",
							label:
								s.density === "comfortable"
									? "Row Spacing: Switch to Compact"
									: "Row Spacing: Switch to Comfortable",
							onSelect: () =>
								void shell.updateSettings({
									density:
										s.density === "comfortable" ? "compact" : "comfortable",
								}),
						},
						{ type: "separator", id: "set-sep-data" },
						{
							id: "set-refresh-db",
							label: "Refresh Database Stats",
							icon: <RefreshCw className="h-3.5 w-3.5" />,
							onSelect: () => void loadDbStats(),
						},
						{
							id: "set-compact-db",
							label: dbUi.compactAction.label,
							icon: <Database className="h-3.5 w-3.5" />,
							disabled: dbUi.compactAction.disabled,
							onSelect: () => void handleCompact(),
						},
						{
							id: "set-export-diag",
							label: dbUi.exportAction.label,
							icon: <Download className="h-3.5 w-3.5" />,
							disabled: dbUi.exportAction.disabled,
							onSelect: () => void handleExportDiagnostics(),
						},
						...(exportResult
							? [
									{
										id: "set-copy-diag-path",
										label: "Copy Diagnostics Export Path",
										icon: <Copy className="h-3.5 w-3.5" />,
										onSelect: () => {
											void navigator.clipboard?.writeText(
												exportResult.exportPath,
											);
										},
									},
								]
							: []),
					],
					{ ariaLabel: "Settings page menu", includeGlobal: true },
				)
			}
			className="mx-auto max-w-3xl space-y-5"
		>
			{/* Page Header + Category Tab Strip */}
			<Tabs
				value={activeTab}
				onValueChange={(next) => setActiveTab(resolveSettingsTab(next))}
				className="space-y-5"
			>
				<div className="space-y-3">
					<div className="flex items-center gap-2.5">
						<div className="flex h-8 w-8 items-center justify-center rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-panel)] text-[var(--accent-prune)]">
							<SettingsIcon className="h-4 w-4 stroke-[1.75]" />
						</div>
						<div>
							<h1 className="text-sm font-semibold text-[var(--ink-primary)]">
								Settings
							</h1>
							<p className="text-xs text-[var(--ink-muted)]">
								Customize Prune&apos;s interface, safety defaults, and local
								database.
							</p>
						</div>
					</div>

					<TabsList variant="underline" aria-label="Settings categories">
						{SETTINGS_TABS.map((tab) => (
							<TabsTrigger key={tab.id} value={tab.id} icon={TAB_ICONS[tab.id]}>
								{tab.label}
							</TabsTrigger>
						))}
					</TabsList>
				</div>

				{/* Tab 1: Appearance & Motion */}
				<TabsContent value="appearance" className="space-y-6">
					<PreferenceGroup
						title="Theme"
						description="Choose how Prune's surfaces, text contrast, and botanical accents appear."
					>
						<div className="p-4">
							<RadioCards
								ariaLabel="Interface Theme"
								value={s.theme}
								onValueChange={(theme) => void shell.updateSettings({ theme })}
								columns={2}
								options={[
									{
										value: "dark",
										label: (
											<span className="inline-flex items-center gap-1.5">
												<Moon className="h-3.5 w-3.5 text-[var(--accent-prune)]" />
												Dark
											</span>
										),
										description: "Low-glare charcoal studio surfaces",
										preview: <ThemeSkeletonPreview theme="dark" />,
									},
									{
										value: "light",
										label: (
											<span className="inline-flex items-center gap-1.5">
												<Sun className="h-3.5 w-3.5 text-[var(--accent-prune)]" />
												Light
											</span>
										),
										description:
											"Crisp daylight surfaces with deep moss accent",
										preview: <ThemeSkeletonPreview theme="light" />,
									},
								]}
							/>
						</div>
					</PreferenceGroup>

					<PreferenceGroup
						title="Row Spacing"
						description="Control vertical density across storage lists, cleaner tiers, and tables."
					>
						<div className="p-4">
							<RadioCards
								ariaLabel="Row Spacing"
								value={s.density}
								onValueChange={(density) =>
									void shell.updateSettings({ density })
								}
								columns={2}
								options={[
									{
										value: "comfortable",
										label: "Comfortable",
										badge: (
											<span className="text-xs text-[var(--ink-muted)] tabular">
												40px rows
											</span>
										),
										description: "Generous vertical breathing room",
										preview: <DensitySkeletonPreview density="comfortable" />,
									},
									{
										value: "compact",
										label: "Compact",
										badge: (
											<span className="text-xs text-[var(--ink-muted)] tabular">
												32px rows
											</span>
										),
										description: "Fits more items per screen",
										preview: <DensitySkeletonPreview density="compact" />,
									},
								]}
							/>
						</div>
					</PreferenceGroup>

					<PreferenceGroup
						title="Motion"
						description="Tune animations across drawers, active indicators, and live counters."
					>
						<PreferenceRow
							titleId="setting-reduced-motion-label"
							title="Reduced Motion"
							description="Reduce animations and visual motion (follows your system setting by default)."
							control={
								<SegmentedControl
									ariaLabelledBy="setting-reduced-motion-label"
									value={s.reducedMotion}
									onValueChange={(reducedMotion) =>
										void shell.updateSettings({ reducedMotion })
									}
									options={REDUCED_MOTION_OPTIONS}
								/>
							}
						>
							<MotionBallPreview setting={s.reducedMotion} />
						</PreferenceRow>
					</PreferenceGroup>
				</TabsContent>

				{/* Tab 2: Security & Behavior */}
				<TabsContent value="security" className="space-y-6">
					<PreferenceGroup
						icon={<Shield className="h-3.5 w-3.5" />}
						title="Security & Restore Points"
						description="Manage admin authorization duration and pre-update system snapshots."
					>
						<PreferenceRow
							titleId="setting-lease-timeout-label"
							title="Admin Password Timeout"
							description="How long Prune remembers admin access before asking again (firmware updates always ask fresh)."
							control={
								<SegmentedControl
									ariaLabelledBy="setting-lease-timeout-label"
									value={s.privilegeLeaseTimeout}
									onValueChange={(privilegeLeaseTimeout) =>
										void shell.updateSettings({ privilegeLeaseTimeout })
									}
									options={PRIVILEGE_TIMEOUT_OPTIONS}
								/>
							}
						/>

						<PreferenceRow
							htmlFor="setting-snapshots-default"
							title="Create Restore Snapshot Before Updates"
							description="Automatically save a system restore point before and after updates when Snapper or Timeshift is available."
							control={
								<Switch
									id="setting-snapshots-default"
									checked={s.snapshotsDefaultOn}
									onCheckedChange={(v) =>
										void shell.updateSettings({ snapshotsDefaultOn: v })
									}
								/>
							}
						/>
					</PreferenceGroup>

					<PreferenceGroup
						title="Trash & Background Lifecycle"
						description="Configure staging trash retention and window closing behavior."
					>
						<PreferenceRow
							titleId="setting-trash-purge-label"
							title="Auto-Delete Prune Trash"
							description="Automatically delete items permanently after this many days (off by default)."
							control={
								<SegmentedControl
									ariaLabelledBy="setting-trash-purge-label"
									value={s.trashAutoPurge}
									onValueChange={(trashAutoPurge) =>
										void shell.updateSettings({ trashAutoPurge })
									}
									options={TRASH_PURGE_OPTIONS}
								/>
							}
						/>

						<PreferenceRow
							htmlFor="setting-keep-in-tray"
							title="Keep Prune in System Tray When Closed"
							description="Closing the window minimizes Prune to the system tray using minimal memory (~40–60 MB) so it reopens instantly."
							control={
								<Switch
									id="setting-keep-in-tray"
									checked={s.keepInTray}
									onCheckedChange={(v) =>
										void shell.updateSettings({ keepInTray: v })
									}
								/>
							}
						/>
					</PreferenceGroup>
				</TabsContent>

				{/* Tab 3: Data & Diagnostics */}
				<TabsContent value="data" className="space-y-6">
					<PreferenceGroup
						icon={<Database className="h-3.5 w-3.5" />}
						title="App Data & Diagnostics (prune.db)"
						description="Local SQLite database storing task history, logs, telemetry samples, and trash index."
						action={
							dbUi.totalDbLabel !== null ? (
								<span className="font-mono text-xs text-[var(--ink-muted)] tabular">
									{dbUi.totalDbLabel}
								</span>
							) : null
						}
					>
						<div className="space-y-4 p-4">
							{dbUi.status === "ready" ? (
								<div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
									{dbUi.statCards.map((stat) => (
										<div
											key={stat.label}
											className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-3.5 py-2.5"
										>
											<div className="text-xs text-[var(--ink-muted)]">
												{stat.label}
											</div>
											<div className="mt-0.5 font-mono text-sm font-semibold text-[var(--ink-primary)] tabular">
												{stat.value}
											</div>
										</div>
									))}
								</div>
							) : dbUi.status === "error" ? (
								<div className="flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--signal-danger)]/40 bg-[var(--signal-danger-soft)] p-3 text-xs text-[var(--ink-primary)]">
									<span className="select-text">
										Unable to load database stats: {dbUi.errorMessage}
									</span>
									<Button
										size="sm"
										variant="outline"
										onClick={() => void loadDbStats()}
									>
										Retry
									</Button>
								</div>
							) : (
								<div className="rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-3 text-xs text-[var(--ink-muted)]">
									Loading database statistics...
								</div>
							)}

							<div className="flex flex-wrap items-center gap-2.5">
								<Button
									size="md"
									variant="secondary"
									disabled={dbUi.compactAction.disabled}
									onClick={() => void handleCompact()}
								>
									{dbUi.compactAction.label}
								</Button>
								<Button
									size="md"
									variant="outline"
									disabled={dbUi.exportAction.disabled}
									onClick={() => void handleExportDiagnostics()}
								>
									<Download className="h-3.5 w-3.5" />
									{dbUi.exportAction.label}
								</Button>
							</div>

							{exportResult && (
								<div className="rounded-[var(--radius-control)] border border-[var(--signal-ok)]/40 bg-[var(--signal-ok-soft)] p-3 text-xs leading-relaxed text-[var(--ink-primary)] select-text">
									Diagnostics report saved (
									{formatBytes(exportResult.bytesWritten)}) to{" "}
									<code className="font-mono break-all">
										{exportResult.exportPath}
									</code>{" "}
									(sensitive data automatically removed).
								</div>
							)}
						</div>
					</PreferenceGroup>
				</TabsContent>
			</Tabs>
		</div>
	);
}
