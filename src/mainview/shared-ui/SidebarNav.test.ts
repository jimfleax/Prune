import { describe, expect, test } from "bun:test";
import type {
	PrivilegeStatusDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import {
	ALL_NAV_ITEMS,
	getNextNavTab,
	NAV_ICON_BY_ID,
	PRIMARY_NAV,
	SECONDARY_NAV,
	TAB_TITLES,
} from "./nav-items";
import {
	getPrivilegeCardMeta,
	resolveEffectiveCollapsed,
	SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX,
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

	test("getNextNavTab wraps across primary and secondary navigation items", () => {
		expect(getNextNavTab("overview", 1)).toBe("storage");
		expect(getNextNavTab("firmware-drivers", 1)).toBe("trash-history");
		expect(getNextNavTab("settings", 1)).toBe("overview");
		expect(getNextNavTab("overview", -1)).toBe("settings");
		expect(getNextNavTab("trash-history", -1)).toBe("firmware-drivers");
	});
});

describe("SidebarNav collapse & privilege status metadata", () => {
	test("resolveEffectiveCollapsed forces rail below 1080px and respects manual preference above", () => {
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
	});

	test("getPrivilegeCardMeta maps all privilege and OS states cleanly", () => {
		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unlocked" }),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Admin Unlocked",
			actionKind: "lock",
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unlocked", commitGuardedActive: true }),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Update In Progress",
			actionKind: "none",
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unlocked", inUse: true }),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Admin Task Running",
			actionKind: "none",
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "locked" }),
				makeCapabilities(),
			),
		).toMatchObject({
			label: "Admin Locked",
			actionKind: "none",
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unavailable", helperInstalled: false }),
				makeCapabilities({ isImmutableOs: false, hasHelperInstalled: false }),
			),
		).toMatchObject({
			label: "Setup Needed",
			actionKind: "setup",
		});

		expect(
			getPrivilegeCardMeta(
				makePrivilege({ state: "unavailable", helperInstalled: false }),
				makeCapabilities({ isImmutableOs: true, hasHelperInstalled: false }),
			),
		).toMatchObject({
			label: "Read-Only System",
			actionKind: "none",
		});
	});
});
