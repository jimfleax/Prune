/**
 * @file PermissionGate.test.ts
 * @description Unit tests for `resolvePermissionGateState` across capability loading, helper status, and immutable OS states.
 * @architecture Tests pure gating logic exported from `./PermissionGate` using synthetic `SystemCapabilities` fixtures.
 * @agent_note Update fixtures if `SystemCapabilities` gains new fields in `#shared/schemas/system.ts`.
 */

import { describe, expect, test } from "bun:test";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import {
	PERMISSION_MARK_SCALE,
	PERMISSION_MARK_SIZE_PX,
	resolvePermissionGateState,
} from "./PermissionGate";
import { PRUNE_MARK_SIZE_PX } from "./PruneMark";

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
		helperUpToDate: true,
		hasFwupd: true,
		hasPkexec: true,
		hasJournalctl: true,
		hasSensors: true,
		mounts: [],
		excludedMounts: [],
		...overrides,
	};
}

describe("resolvePermissionGateState", () => {
	test("returns checking before capabilities load", () => {
		expect(resolvePermissionGateState(null)).toBe("checking");
	});

	test("returns required when helper is not installed or is outdated", () => {
		expect(
			resolvePermissionGateState(
				makeCapabilities({ hasHelperInstalled: false }),
			),
		).toBe("required");
		expect(
			resolvePermissionGateState(
				makeCapabilities({ hasHelperInstalled: true, helperUpToDate: false }),
			),
		).toBe("required");
	});

	test("returns ready when helper is installed and up to date, or on immutable OS", () => {
		expect(resolvePermissionGateState(makeCapabilities())).toBe("ready");
		expect(
			resolvePermissionGateState(
				makeCapabilities({ isImmutableOs: true, hasHelperInstalled: false }),
			),
		).toBe("ready");
	});
});

describe("PermissionGate emblem scaling", () => {
	test("scales the boot-formed Prune mark slightly smaller for the permission screen", () => {
		expect(PERMISSION_MARK_SCALE).toBeGreaterThan(0);
		expect(PERMISSION_MARK_SCALE).toBeLessThan(1);
		expect(PERMISSION_MARK_SIZE_PX).toBe(
			Math.round(PRUNE_MARK_SIZE_PX * PERMISSION_MARK_SCALE),
		);
		expect(PERMISSION_MARK_SIZE_PX).toBeLessThan(PRUNE_MARK_SIZE_PX);
	});
});
