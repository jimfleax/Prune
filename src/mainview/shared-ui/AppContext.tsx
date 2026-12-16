import { createContext, useContext } from "react";
import type {
	InspectorTarget,
	NavTabId,
	ShellAlert,
	ShellState,
	ShellStore,
} from "./shell-store";

export type { InspectorTarget, NavTabId, ShellAlert };

export interface AppShellContextValue
	extends ShellState,
		Pick<
			ShellStore,
			| "navigate"
			| "inspectTarget"
			| "selectJobForInspector"
			| "toggleInspector"
			| "setInspectorOpen"
			| "toggleJobDrawer"
			| "setJobDrawerOpen"
			| "togglePalette"
			| "setPaletteOpen"
			| "setHelperSetupOpen"
			| "openHelperSetup"
			| "installPrivilegedHelper"
			| "refreshCapabilities"
			| "lockPrivilege"
			| "updateSettings"
			| "runSmartScan"
			| "cancelJob"
			| "setMaximized"
			| "reportRpcError"
			| "pushAlert"
			| "dismissAlert"
		> {}

/** Builds the unified context snapshot backed by a `ShellStore`. */
export function buildAppShellContextValue(
	state: ShellState,
	store: ShellStore,
): AppShellContextValue {
	return {
		...state,
		navigate: store.navigate,
		inspectTarget: store.inspectTarget,
		selectJobForInspector: store.selectJobForInspector,
		toggleInspector: store.toggleInspector,
		setInspectorOpen: store.setInspectorOpen,
		toggleJobDrawer: store.toggleJobDrawer,
		setJobDrawerOpen: store.setJobDrawerOpen,
		togglePalette: store.togglePalette,
		setPaletteOpen: store.setPaletteOpen,
		setHelperSetupOpen: store.setHelperSetupOpen,
		openHelperSetup: store.openHelperSetup,
		installPrivilegedHelper: store.installPrivilegedHelper,
		refreshCapabilities: store.refreshCapabilities,
		lockPrivilege: store.lockPrivilege,
		updateSettings: store.updateSettings,
		runSmartScan: store.runSmartScan,
		cancelJob: store.cancelJob,
		setMaximized: store.setMaximized,
		reportRpcError: store.reportRpcError,
		pushAlert: store.pushAlert,
		dismissAlert: store.dismissAlert,
	};
}

export const AppShellContext = createContext<AppShellContextValue | null>(null);

export function useAppShell(): AppShellContextValue {
	const ctx = useContext(AppShellContext);
	if (!ctx) {
		throw new Error("useAppShell must be used inside AppShellContext.Provider");
	}
	return ctx;
}
