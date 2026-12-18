/**
 * @file AppContext.tsx
 * @description React context and hook exposing the application shell state and store actions to feature views.
 * @architecture Bridges `ShellStore` from `./shell-store` into React's context tree via `AppShellContext` and `useAppShell`.
 * @agent_note All feature slices should read shell state and dispatch shell actions through `useAppShell` rather than importing `shell-store` directly.
 */

import { createContext, useContext } from "react";
import type {
	InspectorTarget,
	NavTabId,
	ShellState,
	ShellStore,
} from "./shell-store";

export type { InspectorTarget, NavTabId };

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

/**
 * Builds the unified context snapshot backed by a `ShellStore`.
 * @param state - Current immutable snapshot of shell state.
 * @param store - The `ShellStore` instance providing action methods.
 * @returns Combined state and action object for `AppShellContext.Provider`.
 */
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

/**
 * React context holding the current {@link AppShellContextValue} or `null` outside a provider.
 * @context
 */
export const AppShellContext = createContext<AppShellContextValue | null>(null);

/**
 * Accesses the application shell state and actions from `AppShellContext`.
 * @hook
 * @returns The active {@link AppShellContextValue}.
 * @throws {Error} When called outside `AppShellContext.Provider`.
 */
export function useAppShell(): AppShellContextValue {
	const ctx = useContext(AppShellContext);
	if (!ctx) {
		throw new Error("useAppShell must be used inside AppShellContext.Provider");
	}
	return ctx;
}
