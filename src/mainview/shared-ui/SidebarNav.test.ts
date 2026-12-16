import { describe, expect, test } from "bun:test";
import type {
	PrivilegeStatusDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import type { NavTabId } from "./AppContext";
import {
	ALL_NAV_ITEMS,
	getNextNavTab,
	NAV_ICON_BY_ID,
	PRIMARY_NAV,
	SECONDARY_NAV,
	TAB_TITLES,
} from "./nav-items";
import {
	canToggleSidebarCollapse,
	getCollapseControlMeta,
	getPrivilegeCardMeta,
	readStoredCollapsed,
	resolveEffectiveCollapsed,
	SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX,
	SIDEBAR_STORAGE_KEY,
	writeStoredCollapsed,
} from "./SidebarNav";

function makeCapabilities(
	overrides: Partial<SystemCapabilities> = {},
): SystemCapabilities {
	return {
		distroId: "fedora",
		distroName: "Fedora Linux 42",
		distroFamily: "fedora",
		packageManagers: ["dnf", "flatpak"],
		snapshotTools: ["snapper"],
		isImmutableOs: false,
		hasSystemd: true,
		hasPolkitAgent: true,
		hasHelperInstalled: true,
		hasFwupd: true,
		hasPkexec: true,
		hasJournalctl: true,
		hasSensors: true,
		mounts: [],
		excludedMounts: [],
		...overrides,
	};
}

function makePrivilege(
	overrides: Partial<PrivilegeStatusDto> = {},
): PrivilegeStatusDto {
	return {
		state: "locked",
		scope: null,
		expiresAt: null,
		remainingMs: null,
		helperInstalled: true,
		helperPath: "/usr/lib/prune/prune-helper",
		polkitAgentDetected: true,
		...overrides,
	};
}

describe("Navigation registry & keyboard traversal", () => {
	test("registers all 8 pages without duplicates and maps TAB_TITLES", () => {
		expect(PRIMARY_NAV).toHaveLength(6);
		expect(SECONDARY_NAV).toHaveLength(2);
		expect(ALL_NAV_ITEMS).toHaveLength(8);

		const ids = ALL_NAV_ITEMS.map((item) => item.id);
		expect(new Set(ids).size).toBe(8);
		for (const item of ALL_NAV_ITEMS) {
			expect(TAB_TITLES[item.id]).toBe(item.title);
			expect(NAV_ICON_BY_ID[item.id]).toBe(item.icon);
			expect(item.commandLabel.length).toBeGreaterThan(0);
			expect(item.keywords.length).toBeGreaterThan(0);
			expect(item.icon).toBeDefined();
		}
	});

	test("getNextNavTab wraps across full 8-item cycle and handles unknown tab ids", () => {
		expect(getNextNavTab("overview", 1)).toBe("storage");
		expect(getNextNavTab("firmware-drivers", 1)).toBe("trash-history");
		expect(getNextNavTab("settings", 1)).toBe("overview");
		expect(getNextNavTab("overview", -1)).toBe("settings");
		expect(getNextNavTab("trash-history", -1)).toBe("firmware-drivers");

		// Complete forward walk visits every item in ALL_NAV_ITEMS order and wraps.
		const startId: NavTabId = ALL_NAV_ITEMS[0]?.id ?? "overview";
		let cursor: NavTabId = startId;
		const forwardVisited: NavTabId[] = [cursor];
		for (let i = 1; i < ALL_NAV_ITEMS.length; i++) {
			cursor = getNextNavTab(cursor, 1);
			forwardVisited.push(cursor);
		}
		expect(forwardVisited).toEqual(ALL_NAV_ITEMS.map((item) => item.id));
		expect(getNextNavTab(cursor, 1)).toBe(startId);

		// Complete backward walk returns to start.
		let backCursor: NavTabId = startId;
		for (let i = 0; i < ALL_NAV_ITEMS.length; i++) {
			backCursor = getNextNavTab(backCursor, -1);
		}
		expect(backCursor).toBe(startId);

		// Unknown tab IDs safely fall back to the first tab.
		expect(getNextNavTab("nonexistent" as NavTabId, 1)).toBe("overview");
		expect(getNextNavTab("nonexistent" as NavTabId, -1)).toBe("overview");
	});
});

describe("SidebarNav collapse, resize & persistence helpers", () => {
	test("resolveEffectiveCollapsed forces rail below 1080px and preserves manual preference across resize", () => {
		expect(
			resolveEffectiveCollapsed(false, SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX - 1),
		).toBe(true);
		expect(
			resolveEffectiveCollapsed(true, SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX - 1),
		).toBe(true);
		expect(
			resolveEffectiveCollapsed(false, SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX),
		).toBe(false);
		expect(
			resolveEffectiveCollapsed(true, SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX),
		).toBe(true);

		// Simulate resize narrow -> wide with manual preference false: restores expanded.
		expect(resolveEffectiveCollapsed(false, 900)).toBe(true);
		expect(resolveEffectiveCollapsed(false, 1280)).toBe(false);
		// With manual preference true: stays collapsed on wide viewport.
		expect(resolveEffectiveCollapsed(true, 1280)).toBe(true);
	});

	test("readStoredCollapsed and writeStoredCollapsed persist safely and tolerate sandbox storage errors", () => {
		const map = new Map<string, string>();
		const memoryStorage: Pick<Storage, "getItem" | "setItem"> = {
			getItem: (key) => map.get(key) ?? null,
			setItem: (key, value) => {
				map.set(key, value);
			},
		};

		expect(readStoredCollapsed(memoryStorage)).toBe(false);
		expect(writeStoredCollapsed(true, memoryStorage)).toBe(true);
		expect(map.get(SIDEBAR_STORAGE_KEY)).toBe("true");
		expect(readStoredCollapsed(memoryStorage)).toBe(true);

		expect(writeStoredCollapsed(false, memoryStorage)).toBe(true);
		expect(map.get(SIDEBAR_STORAGE_KEY)).toBe("false");
		expect(readStoredCollapsed(memoryStorage)).toBe(false);

		// Non-"true" garbage values default to false.
		map.set(SIDEBAR_STORAGE_KEY, "yes");
		expect(readStoredCollapsed(memoryStorage)).toBe(false);

		// Throwing storage does not throw out of helpers.
		const failingStorage: Pick<Storage, "getItem" | "setItem"> = {
			getItem: () => {
				throw new Error("SecurityError");
			},
			setItem: () => {
				throw new Error("QuotaExceededError");
			},
		};
		expect(readStoredCollapsed(failingStorage)).toBe(false);
		expect(writeStoredCollapsed(true, failingStorage)).toBe(false);
	});

	test("canToggleSidebarCollapse and getCollapseControlMeta describe narrow vs wide control states", () => {
		expect(
			canToggleSidebarCollapse(SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX - 1),
		).toBe(false);
		expect(canToggleSidebarCollapse(SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX)).toBe(
			true,
		);

		expect(getCollapseControlMeta(false, 900)).toEqual({
			isNarrowViewport: true,
			isCollapsed: true,
			canToggle: false,
			tooltip: "Sidebar auto-collapses on narrow windows",
		});

		expect(getCollapseControlMeta(false, 1280)).toEqual({
			isNarrowViewport: false,
			isCollapsed: false,
			canToggle: true,
			tooltip: "Collapse sidebar",
		});

		expect(getCollapseControlMeta(true, 1280)).toEqual({
			isNarrowViewport: false,
			isCollapsed: true,
			canToggle: true,
			tooltip: "Expand sidebar",
		});
	});

	test("getPrivilegeCardMeta maps all privilege, precedence, null, and OS states cleanly", () => {
		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unlocked" }),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Admin Unlocked",
			actionKind: "lock",
			actionLabel: "Lock",
			dotClass: "bg-[var(--signal-ok)]",
			textClass: "text-[var(--signal-ok)]",
		});

		// Precedence: commitGuardedActive overrides inUse and unlocked.
		expect(
			getPrivilegeCardMeta(
				makePrivilege({
					state: "unlocked",
					commitGuardedActive: true,
					inUse: true,
				}),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Update In Progress",
			actionKind: "none",
			actionLabel: null,
			dotClass: "bg-[var(--signal-warn)]",
			textClass: "text-[var(--signal-warn)]",
		});

		// Precedence: inUse overrides unlocked.
		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unlocked", inUse: true }),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Admin Task Running",
			actionKind: "none",
			actionLabel: null,
			dotClass: "bg-[var(--accent-prune)]",
			textClass: "text-[var(--accent-prune)]",
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "locked" }),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Admin Locked",
			actionKind: "none",
			actionLabel: null,
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unavailable", helperInstalled: false }),
				makeCapabilities({ isImmutableOs: false, hasHelperInstalled: false }),
			),
		).toMatchObject({
			label: "Setup Needed",
			actionKind: "setup",
			actionLabel: "Enable",
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unavailable", helperInstalled: false }),
				makeCapabilities({ isImmutableOs: true, hasHelperInstalled: false }),
			),
		).toMatchObject({
			label: "Read-Only System",
			actionKind: "none",
			actionLabel: null,
		});

		// Initial loading state (null privilegeStatus and null capabilities).
		expect(getPrivilegeCardMeta(null, null)).toMatchObject({
			label: "Setup Needed",
			actionKind: "setup",
			actionLabel: "Enable",
		});
		expect(
			getPrivilegeCardMeta(null, makeCapabilities({ isImmutableOs: true })),
		).toMatchObject({
			label: "Read-Only System",
			actionKind: "none",
			actionLabel: null,
		});
	});
});
