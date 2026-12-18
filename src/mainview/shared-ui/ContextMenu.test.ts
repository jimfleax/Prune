/**
 * @file ContextMenu.test.ts
 * @description Unit tests for context menu entry sanitization and global context menu construction.
 * @architecture Tests `sanitizeContextMenuEntries` from `./context-menu-utils` and `buildGlobalContextMenuEntries` from `./ContextMenu`.
 * @agent_note Keep test cases aligned with `GlobalContextMenuInput` flags (especially `canNavigate` gating during boot/permission lock).
 */

import { describe, expect, it } from "bun:test";
import { buildGlobalContextMenuEntries } from "./ContextMenu";
import {
	type ContextMenuEntry,
	sanitizeContextMenuEntries,
} from "./context-menu-utils";

const noop = () => {};

describe("sanitizeContextMenuEntries", () => {
	it("removes leading, trailing, duplicate separators and empty section labels", () => {
		const raw: ContextMenuEntry[] = [
			{ type: "separator", id: "s0" },
			{ type: "label", id: "l-empty", label: "Empty" },
			{ type: "separator", id: "s1" },
			{ type: "label", id: "l-nav", label: "Navigation" },
			{ id: "a", label: "Overview", onSelect: noop },
			{ type: "separator", id: "s2" },
			{ type: "separator", id: "s3" },
			{ id: "b", label: "Storage", onSelect: noop },
			{ type: "separator", id: "s4" },
			{ type: "label", id: "l-trailing", label: "Trailing" },
		];
		const sanitized = sanitizeContextMenuEntries(raw);
		expect(sanitized.map((e) => e.id)).toEqual(["l-nav", "a", "s2", "b"]);
	});
});

describe("buildGlobalContextMenuEntries", () => {
	it("includes navigation, workspace quick actions, reload, and window controls when ready", () => {
		const entries = sanitizeContextMenuEntries(
			buildGlobalContextMenuEntries({
				canNavigate: true,
				activeTab: "storage",
				onNavigate: noop,
				onOpenCommandPalette: noop,
				onRunSmartScan: noop,
				inspectorOpen: false,
				onToggleInspector: noop,
				jobDrawerOpen: true,
				onToggleJobDrawer: noop,
				canInstallHelper: true,
				needsHelperSetup: false,
				onOpenHelperSetup: noop,
				canLockPrivilege: true,
				onLockPrivilege: noop,
				onRefreshData: noop,
				onReloadWindow: noop,
				isMaximized: false,
				onMinimize: noop,
				onToggleMaximize: noop,
				onOpenAbout: noop,
				onCloseWindow: noop,
			}),
		);

		const ids = entries.map((e) => e.id);
		expect(ids).toContain("global-nav-overview");
		expect(ids).toContain("global-nav-storage");
		expect(ids).toContain("global-command-palette");
		expect(ids).toContain("global-refresh-data");
		expect(ids).toContain("global-reload-window");
		expect(ids).toContain("global-about");

		const activeNav = entries.find((e) => e.id === "global-nav-storage");
		expect(activeNav && "checked" in activeNav ? activeNav.checked : null).toBe(
			true,
		);
	});

	it("omits navigation and workspace actions when locked behind boot or permission gate", () => {
		const entries = sanitizeContextMenuEntries(
			buildGlobalContextMenuEntries({
				canNavigate: false,
				activeTab: "overview",
				onNavigate: noop,
				onOpenCommandPalette: noop,
				onRunSmartScan: noop,
				inspectorOpen: false,
				onToggleInspector: noop,
				jobDrawerOpen: false,
				onToggleJobDrawer: noop,
				canInstallHelper: false,
				needsHelperSetup: false,
				onOpenHelperSetup: noop,
				canLockPrivilege: false,
				onLockPrivilege: noop,
				onRefreshData: noop,
				onReloadWindow: noop,
				isMaximized: true,
				onMinimize: noop,
				onToggleMaximize: noop,
				onOpenAbout: noop,
				onCloseWindow: noop,
			}),
		);

		const ids = entries.map((e) => e.id);
		expect(ids).not.toContain("global-nav-overview");
		expect(ids).toContain("global-refresh-data");
		expect(ids).toContain("global-reload-window");
		expect(ids).toContain("global-about");
	});
});
