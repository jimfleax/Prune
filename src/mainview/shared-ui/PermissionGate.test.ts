/**
 * @file PermissionGate.test.ts
 * @description Unit tests for `resolvePermissionGateState` across capability loading, helper status, and immutable OS states.
 * @architecture Tests pure gating logic exported from `./PermissionGate` using synthetic `SystemCapabilities` fixtures.
 * @agent_note Update fixtures if `SystemCapabilities` gains new fields in `#shared/schemas/system.ts`.
 */

import { describe, expect, test } from "bun:test";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { resolvePermissionGateState } from "./PermissionGate";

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
