/**
 * @file SidebarNav.test.ts
 * @description Unit tests for navigation registry, keyboard traversal, sidebar collapse rules, and footer status metadata.
 * @architecture Tests pure helpers from `./nav-items` and `./SidebarNav` using `bun:test` with synthetic capability and job fixtures.
 * @agent_note Update expected tab counts or breakpoint values here if navigation items or `SIDEBAR_AUTO_COLLAPSE_BREAKPOINT_PX` change.
 */

import { describe, expect, test } from "bun:test";
import type {
	JobRecord,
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
	getSidebarFooterMeta,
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

function makeActiveJob(overrides: Partial<JobRecord> = {}): JobRecord {
	return {
		id: "job-1",
		domain: "overview",
		kind: "smart_scan",
		lane: "scan",
		status: "running",
		cancelMode: "immediate",
		progressPct: 42,
		phase: "preparing",
		argvPreview: [],
		createdAt: 1,
		startedAt: 1,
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

	test("getSidebarFooterMeta prioritizes safety, active work, staged trash, offline state, and resting scan", () => {
		const emptyTrash = { pendingCount: 0, totalBytes: 0 };

		// 1. Commit-guarded update wins over everything else.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({
					state: "unlocked",
					commitGuardedActive: true,
					inUse: true,
				}),
				capabilities: makeCapabilities(),
				trashSummary: { pendingCount: 3, totalBytes: 1024 * 1024 },
				networkOnline: false,
				activeJob: makeActiveJob(),
			}),
		).toMatchObject({
			kind: "commit-guarded",
			label: "Update In Progress",
			actionKind: "none",
			actionLabel: null,
			dotClass: "bg-[var(--signal-warn)]",
		});

		// 2. Active admin task overrides unlocked lease.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({ state: "unlocked", inUse: true }),
				capabilities: makeCapabilities(),
				trashSummary: emptyTrash,
				networkOnline: true,
			}),
		).toMatchObject({
			kind: "in-use",
			label: "Admin Task Running",
			actionKind: "none",
			actionLabel: null,
			dotClass: "bg-[var(--accent-prune)]",
		});

		// 3. Unlocked session shows remaining countdown and Lock trigger.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({
					state: "unlocked",
					remainingMs: 125_000,
				}),
				capabilities: makeCapabilities(),
				trashSummary: emptyTrash,
				networkOnline: true,
			}),
		).toMatchObject({
			kind: "unlocked",
			label: "Admin Unlocked",
			detail: "Locks in 02:05",
			actionKind: "lock",
			actionLabel: "Lock",
			dotClass: "bg-[var(--signal-ok)]",
		});

		// 4. Missing helper on mutable OS shows setup fallback.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({
					state: "unavailable",
					helperInstalled: false,
				}),
				capabilities: makeCapabilities({
					isImmutableOs: false,
					hasHelperInstalled: false,
				}),
				trashSummary: emptyTrash,
				networkOnline: true,
			}),
		).toMatchObject({
			kind: "setup",
			label: "Permissions Needed",
			actionKind: "setup",
			actionLabel: "Enable",
		});

		// 5. Running background task takes priority over trash/offline/idle.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({ state: "locked" }),
				capabilities: makeCapabilities(),
				trashSummary: { pendingCount: 2, totalBytes: 2048 },
				networkOnline: false,
				activeJob: makeActiveJob({ kind: "storage_scan", progressPct: 68 }),
			}),
		).toMatchObject({
			kind: "active-job",
			label: "Disk Space Scan",
			detail: "68% · View progress",
			actionKind: "jobs",
			actionLabel: "Tasks",
		});

		// 6. Staged trash summary links directly to trash-history review.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({ state: "locked" }),
				capabilities: makeCapabilities(),
				trashSummary: { pendingCount: 4, totalBytes: 1536 * 1024 * 1024 },
				networkOnline: false,
			}),
		).toMatchObject({
			kind: "trash",
			label: "Staging Trash",
			detail: "1.50 GB · 4 items",
			actionKind: "trash",
			actionLabel: "Review",
		});

		// 7. Offline notice when locked with no active job or staged trash.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({ state: "locked" }),
				capabilities: makeCapabilities(),
				trashSummary: emptyTrash,
				networkOnline: false,
			}),
		).toMatchObject({
			kind: "offline",
			label: "Offline",
			detail: "Update checks paused",
			actionKind: "none",
			actionLabel: null,
		});

		// 8. Resting state offers one-tap Smart Scan trigger across all pages.
		expect(
			getSidebarFooterMeta({
				privilegeStatus: makePrivilege({ state: "locked" }),
				capabilities: makeCapabilities(),
				trashSummary: emptyTrash,
				networkOnline: true,
			}),
		).toMatchObject({
			kind: "scan",
			label: "Smart Scan",
			detail: "Check reclaimable space",
			actionKind: "scan",
			actionLabel: "Run",
			dotClass: null,
		});
	});
});
