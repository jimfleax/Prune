import { MotionConfig } from "motion/react";
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { SettingsDto } from "#shared/schemas/system.ts";
import { CleanerPanel } from "./features/cleaner/CleanerPanel";
import { FirmwareDriversPanel } from "./features/firmware-drivers/FirmwareDriversPanel";
import { OverviewPanel } from "./features/overview/OverviewPanel";
import { SettingsPanel } from "./features/settings/SettingsPanel";
import { StoragePanel } from "./features/storage/StoragePanel";
import { TelemetryPanel } from "./features/telemetry/TelemetryPanel";
import { TrashHistoryPanel } from "./features/trash-history/TrashHistoryPanel";
import { UpdatesPanel } from "./features/updates/UpdatesPanel";
import {
	AppShellContext,
	buildAppShellContextValue,
} from "./shared-ui/AppContext";
import { AppShell } from "./shared-ui/AppShell";
import { CommandPalette } from "./shared-ui/CommandPalette";
import { mapReducedMotion } from "./shared-ui/format";
import { Button, KiboCodeBlock, ModalSheet } from "./shared-ui/primitives";
import { createShellStore } from "./shared-ui/shell-store";

export function App() {
	const [store] = useState(() => createShellStore());
	const state = useSyncExternalStore(store.subscribe, store.getSnapshot);

	// Sync Theme, Density, and Reduced Motion attributes onto <html> and localStorage.
	const settings = state.settings;
	useEffect(() => {
		if (!settings) return;
		const root = document.documentElement;
		root.setAttribute("data-theme", settings.theme);
		root.setAttribute("data-density", settings.density);
		root.setAttribute("data-reduced-motion", settings.reducedMotion);
		try {
			localStorage.setItem(
				"prune.ui.prefs",
				JSON.stringify({
					theme: settings.theme,
					density: settings.density,
					reducedMotion: settings.reducedMotion,
				}),
			);
		} catch {
			// Ignore storage quota or sandbox restrictions.
		}
	}, [settings]);

	useEffect(() => {
		document.documentElement.dataset.maximized = String(state.isMaximized);
	}, [state.isMaximized]);

	// Ctrl+K Command Palette shortcut in WebKitGTK.
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
				e.preventDefault();
				store.togglePalette();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [store]);

	// Bootstrap shell store + live subscriptions + focus/visibility privilege sync.
	useEffect(() => {
		void store.bootstrap();

		const syncPrivilege = () => {
			void store.syncPrivilege();
		};
		const onVisibilityChange = () => {
			if (document.visibilityState === "visible") {
				syncPrivilege();
			}
		};
		window.addEventListener("focus", syncPrivilege);
		document.addEventListener("visibilitychange", onVisibilityChange);

		return () => {
			window.removeEventListener("focus", syncPrivilege);
			document.removeEventListener("visibilitychange", onVisibilityChange);
			store.dispose();
		};
	}, [store]);

	const contextValue = useMemo(
		() => buildAppShellContextValue(state, store),
		[state, store],
	);

	const canLock =
		state.privilegeStatus?.state === "unlocked" &&
		!state.privilegeStatus.commitGuardedActive &&
		!state.privilegeStatus.inUse;

	const initialReducedMotion =
		state.settings?.reducedMotion ??
		(document.documentElement.dataset.reducedMotion as
			| SettingsDto["reducedMotion"]
			| undefined) ??
		"auto";

	return (
		<MotionConfig reducedMotion={mapReducedMotion(initialReducedMotion)}>
			<AppShellContext.Provider value={contextValue}>
				<AppShell>
					{state.activeTab === "overview" && <OverviewPanel />}
					{state.activeTab === "storage" && <StoragePanel />}
					{state.activeTab === "cleaner" && <CleanerPanel />}
					{state.activeTab === "telemetry" && <TelemetryPanel />}
					{state.activeTab === "updates" && <UpdatesPanel />}
					{state.activeTab === "firmware-drivers" && <FirmwareDriversPanel />}
					{state.activeTab === "trash-history" && <TrashHistoryPanel />}
					{state.activeTab === "settings" && <SettingsPanel />}
				</AppShell>

				<CommandPalette
					open={state.paletteOpen}
					onOpenChange={store.setPaletteOpen}
					onSelectTab={store.navigate}
					onRunSmartScan={() => void store.runSmartScan()}
					onToggleInspector={store.toggleInspector}
					onToggleJobDrawer={store.toggleJobDrawer}
					onLockPrivilege={() => void store.lockPrivilege()}
					onRefreshCapabilities={() => void store.refreshCapabilities()}
					onOpenHelperSetup={store.openHelperSetup}
					canLockPrivilege={canLock}
					canInstallHelper={Boolean(
						state.capabilities && !state.capabilities.isImmutableOs,
					)}
				/>

				<ModalSheet
					open={state.helperSetupOpen}
					onOpenChange={store.setHelperSetupOpen}
					title={
						state.capabilities?.hasHelperInstalled
							? "Update Admin Helper"
							: "Enable Admin Maintenance"
					}
					description="Prune runs safely as a normal app and installs only a small, verified admin helper and permission policy using one password prompt."
					footer={
						<>
							<Button
								variant="secondary"
								disabled={state.installingHelper}
								onClick={() => store.setHelperSetupOpen(false)}
							>
								Cancel
							</Button>
							<Button
								variant="primary"
								disabled={
									state.installingHelper ||
									Boolean(state.capabilities?.isImmutableOs)
								}
								onClick={() => void store.installPrivilegedHelper()}
							>
								{state.installingHelper
									? "Waiting for Password..."
									: "Authorize & Install (1 Prompt)"}
							</Button>
						</>
					}
				>
					<div className="space-y-3 text-xs">
						<div className="space-y-1.5">
							{(state.helperPlan?.assets ?? []).map((asset) => (
								<div
									key={asset.targetPath}
									className="prune-row flex flex-wrap items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-3 py-1.5"
								>
									<div className="min-w-0">
										<div className="truncate font-mono font-medium text-[var(--ink-primary)]">
											{asset.targetPath}
										</div>
										<div className="font-mono text-xs text-[var(--ink-muted)]">
											sha256: {asset.sha256.slice(0, 16)}…
										</div>
									</div>
									<span className="font-mono text-xs text-[var(--ink-muted)]">
										System-owned (root · 0{asset.mode.toString(8)})
									</span>
								</div>
							))}
						</div>

						{state.helperPlan && (
							<KiboCodeBlock
								label="Installer Command (SHA-256 Verified)"
								lines={[state.helperPlan.argv.join(" ")]}
							/>
						)}
					</div>
				</ModalSheet>
			</AppShellContext.Provider>
		</MotionConfig>
	);
}

export default App;
