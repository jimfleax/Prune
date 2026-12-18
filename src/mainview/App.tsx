/**
 * @file App.tsx
 * @description Root React application component managing shell state, theme synchronization, privilege gating, and view routing.
 * @architecture Top-level UI orchestrator in `src/mainview/` connecting `createShellStore`, `AppShell`, `ContextMenuProvider`, and all feature panels.
 * @agent_note Preserves `MotionConfig` reduced-motion mapping and startup smart-scan triggers; do not bypass `PermissionGate` or `BootScreen`.
 */
import { LayoutGroup, MotionConfig } from "motion/react";
import {
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import type { SettingsDto } from "#shared/schemas/system.ts";
import { CleanerPanel } from "./features/cleaner/CleanerPanel";
import { FirmwareDriversPanel } from "./features/firmware-drivers/FirmwareDriversPanel";
import { OverviewPanel } from "./features/overview/OverviewPanel";
import { SettingsPanel } from "./features/settings/SettingsPanel";
import { StoragePanel } from "./features/storage/StoragePanel";
import { TelemetryPanel } from "./features/telemetry/TelemetryPanel";
import { TrashHistoryPanel } from "./features/trash-history/TrashHistoryPanel";
import { UpdatesPanel } from "./features/updates/UpdatesPanel";
import { rpc } from "./rpc-client";
import { AboutModal } from "./shared-ui/AboutModal";
import {
	AppShellContext,
	buildAppShellContextValue,
} from "./shared-ui/AppContext";
import { AppShell } from "./shared-ui/AppShell";
import { BootScreen } from "./shared-ui/BootScreen";
import { CommandPalette } from "./shared-ui/CommandPalette";
import {
	buildGlobalContextMenuEntries,
	ContextMenuProvider,
} from "./shared-ui/ContextMenu";
import { mapReducedMotion } from "./shared-ui/format";
import {
	PermissionGate,
	PermissionPromptBody,
	resolvePermissionGateState,
} from "./shared-ui/PermissionGate";
import { Button, ModalSheet } from "./shared-ui/primitives";
import { canLockPrivilege, createShellStore } from "./shared-ui/shell-store";

function App() {
	const [store] = useState(() => createShellStore());
	const state = useSyncExternalStore(store.subscribe, store.getSnapshot);
	const [bootComplete, setBootComplete] = useState(false);
	const [aboutOpen, setAboutOpen] = useState(false);
	const [appVersion, setAppVersion] = useState("");
	const startupSmartScanTriggeredRef = useRef(false);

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

	const permissionGateState = resolvePermissionGateState(state.capabilities);

	// Run a read-only Smart System Scan automatically once after startup completes.
	useEffect(() => {
		if (!bootComplete || permissionGateState !== "ready") return;
		if (startupSmartScanTriggeredRef.current) return;
		startupSmartScanTriggeredRef.current = true;

		const hasActiveOverviewJob = store
			.getSnapshot()
			.jobs.some(
				(j) =>
					(j.kind === "smart_scan" || j.kind === "one_tap_optimize") &&
					(j.status === "queued" ||
						j.status === "running" ||
						j.status === "waiting-for-lock" ||
						j.status === "cancelling"),
			);
		if (!hasActiveOverviewJob) {
			void store.runSmartScan();
		}
	}, [bootComplete, permissionGateState, store]);

	// Ctrl+K Command Palette shortcut in WebKitGTK (active only after boot and unlock).
	useEffect(() => {
		const onKeyDown = (e: KeyboardEvent) => {
			if (!bootComplete || permissionGateState !== "ready") return;
			if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
				e.preventDefault();
				store.togglePalette();
			}
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [store, bootComplete, permissionGateState]);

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

	useEffect(() => {
		let active = true;
		void rpc.request.getAppVersion().then((res) => {
			if (active && res.ok && res.data.version) {
				setAppVersion(`v${res.data.version}`);
			}
		});
		return () => {
			active = false;
		};
	}, []);

	const canLock = canLockPrivilege(state.privilegeStatus);
	const canNavigate = bootComplete && permissionGateState === "ready";
	const canInstallHelper = Boolean(
		state.capabilities && !state.capabilities.isImmutableOs,
	);
	const needsHelperSetup = Boolean(
		state.capabilities &&
			(!state.capabilities.hasHelperInstalled ||
				state.capabilities.helperUpToDate === false),
	);

	const getGlobalEntries = useCallback(
		() =>
			buildGlobalContextMenuEntries({
				canNavigate,
				activeTab: state.activeTab,
				onNavigate: store.navigate,
				onOpenCommandPalette: () => store.setPaletteOpen(true),
				onRunSmartScan: () => void store.runSmartScan(),
				inspectorOpen: state.inspectorOpen,
				onToggleInspector: store.toggleInspector,
				jobDrawerOpen: state.jobDrawerOpen,
				onToggleJobDrawer: store.toggleJobDrawer,
				canInstallHelper,
				needsHelperSetup,
				onOpenHelperSetup: store.openHelperSetup,
				canLockPrivilege: canLock,
				onLockPrivilege: () => void store.lockPrivilege(),
				onRefreshData: () => void store.refreshCapabilities(),
				onReloadWindow: () => window.location.reload(),
				isMaximized: state.isMaximized,
				onMinimize: () => void rpc.request.windowMinimize(),
				onToggleMaximize: () =>
					void rpc.request.windowToggleMaximize().then((res) => {
						if (res.ok) store.setMaximized(res.data.maximized);
					}),
				onOpenAbout: () => setAboutOpen(true),
				onCloseWindow: () => void rpc.request.windowClose(),
			}),
		[
			canInstallHelper,
			canLock,
			canNavigate,
			needsHelperSetup,
			state.activeTab,
			state.inspectorOpen,
			state.isMaximized,
			state.jobDrawerOpen,
			store,
		],
	);

	const initialReducedMotion =
		state.settings?.reducedMotion ??
		(document.documentElement.dataset.reducedMotion as
			| SettingsDto["reducedMotion"]
			| undefined) ??
		"auto";

	return (
		<MotionConfig reducedMotion={mapReducedMotion(initialReducedMotion)}>
			<AppShellContext.Provider value={contextValue}>
				<ContextMenuProvider getGlobalEntries={getGlobalEntries}>
					<LayoutGroup id="prune-startup">
						{!bootComplete ? (
							<BootScreen
								capabilities={state.capabilities}
								isMaximized={state.isMaximized}
								onMaximizedChange={store.setMaximized}
								onBootComplete={() => setBootComplete(true)}
								onOpenAbout={() => setAboutOpen(true)}
							/>
						) : permissionGateState !== "ready" ? (
							<PermissionGate
								gateState={permissionGateState}
								capabilities={state.capabilities}
								installingHelper={state.installingHelper}
								isMaximized={state.isMaximized}
								alerts={state.alerts}
								onMaximizedChange={store.setMaximized}
								onEnablePermissions={() => void store.installPrivilegedHelper()}
								onRefreshCapabilities={() => void store.refreshCapabilities()}
								onOpenAbout={() => setAboutOpen(true)}
							/>
						) : (
							<>
								<AppShell onOpenAbout={() => setAboutOpen(true)}>
									{state.activeTab === "overview" && <OverviewPanel />}
									{state.activeTab === "storage" && <StoragePanel />}
									{state.activeTab === "cleaner" && <CleanerPanel />}
									{state.activeTab === "telemetry" && <TelemetryPanel />}
									{state.activeTab === "updates" && <UpdatesPanel />}
									{state.activeTab === "firmware-drivers" && (
										<FirmwareDriversPanel />
									)}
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
									canInstallHelper={canInstallHelper}
								/>

								<ModalSheet
									open={state.helperSetupOpen}
									onOpenChange={store.setHelperSetupOpen}
									busy={state.installingHelper}
									title={
										state.capabilities?.hasHelperInstalled
											? "Update Admin Permissions"
											: "Allow Admin Permissions"
									}
									description="Prune needs your permission to run system cleanup and updates safely."
									maxWidthClass="max-w-md"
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
													: state.capabilities?.hasHelperInstalled
														? "Update Permissions"
														: "Allow Admin Permissions"}
											</Button>
										</>
									}
								>
									<PermissionPromptBody
										isUpdate={Boolean(state.capabilities?.hasHelperInstalled)}
									/>
								</ModalSheet>
							</>
						)}
					</LayoutGroup>
					<AboutModal
						open={aboutOpen}
						onOpenChange={setAboutOpen}
						appVersion={appVersion}
						capabilities={state.capabilities}
					/>
				</ContextMenuProvider>
			</AppShellContext.Provider>
		</MotionConfig>
	);
}

export default App;
