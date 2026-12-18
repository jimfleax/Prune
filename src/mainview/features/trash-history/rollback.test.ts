/**
 * @file rollback.test.ts
 * @description Unit tests for `buildRollbackCommand` across Snapper, Timeshift, and persisted note hints.
 * @architecture Verifies rollback CLI synthesis in pure Bun without DOM or backend dependencies.
 * @agent_note Run with `bun run test`; keep `makeHistoryItem` and `makeCaps` fixtures aligned with `#shared/schemas/system.ts`.
 */
import { describe, expect, test } from "bun:test";
import type {
	ActionHistoryDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import { buildRollbackCommand } from "./rollback";

function makeHistoryItem(
	overrides: Partial<ActionHistoryDto> = {},
): ActionHistoryDto {
	return {
		id: "act_1",
		jobId: "job_1",
		domain: "updates",
		actionType: "pkg_upgrade",
		summary: "Updated dnf packages",
		bytesDelta: 0,
		rollbackRef: "41..42",
		inspector: {
			timestamp: 1_700_000_000_000,
		},
		status: "succeeded",
		createdAt: 1_700_000_000_000,
		...overrides,
	};
}

function makeCaps(
	overrides: Partial<SystemCapabilities> = {},
): SystemCapabilities {
	return {
		distroId: "fedora",
		distroName: "Fedora Linux",
		distroFamily: "fedora",
		packageManagers: ["dnf"],
		snapshotTools: ["snapper"],
		snapperConfig: "root",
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

describe("buildRollbackCommand", () => {
	test("returns null for non-updates entries or missing rollbackRef", () => {
		expect(
			buildRollbackCommand(
				makeHistoryItem({ domain: "cleaner", rollbackRef: "job:1" }),
				makeCaps(),
			),
		).toBeNull();
		expect(
			buildRollbackCommand(makeHistoryItem({ rollbackRef: null }), makeCaps()),
		).toBeNull();
		expect(
			buildRollbackCommand(
				makeHistoryItem({
					rollbackRef: null,
					inspector: { timestamp: 1, notes: "Review /var/log/apt/history.log" },
				}),
				makeCaps(),
			),
		).toBeNull();
	});

	test("prefers persisted item.inspector.notes rollback hint when present", () => {
		const item = makeHistoryItem({
			rollbackRef: "41..42",
			inspector: {
				timestamp: 1,
				notes: "sudo snapper -c system undochange 41..42",
			},
		});
		expect(
			buildRollbackCommand(item, makeCaps({ snapperConfig: "other" })),
		).toBe("sudo snapper -c system undochange 41..42");

		const timeshiftItem = makeHistoryItem({
			rollbackRef: "2026-04-01_12-00-00",
			inspector: {
				timestamp: 1,
				notes: "sudo timeshift --restore --snapshot '2026-04-01_12-00-00'",
			},
		});
		expect(
			buildRollbackCommand(
				timeshiftItem,
				makeCaps({ snapshotTools: ["snapper"], snapperConfig: "system" }),
			),
		).toBe("sudo timeshift --restore --snapshot '2026-04-01_12-00-00'");
	});

	test("ignores non-command inspector notes and falls back dynamically", () => {
		const item = makeHistoryItem({
			rollbackRef: "41..42",
			inspector: {
				timestamp: 1,
				notes: "Pre/post snapshot created",
			},
		});
		expect(
			buildRollbackCommand(
				item,
				makeCaps({ snapshotTools: ["snapper"], snapperConfig: "system" }),
			),
		).toBe("sudo snapper -c system undochange 41..42");
	});

	test("uses dynamic capabilities.snapperConfig without hardcoding -c root", () => {
		const rangeItem = makeHistoryItem({ rollbackRef: "10..11" });
		expect(
			buildRollbackCommand(
				rangeItem,
				makeCaps({ snapshotTools: ["snapper"], snapperConfig: "system" }),
			),
		).toBe("sudo snapper -c system undochange 10..11");

		expect(
			buildRollbackCommand(
				rangeItem,
				makeCaps({ snapshotTools: ["snapper"], snapperConfig: null }),
			),
		).toBe("sudo snapper undochange 10..11");

		expect(buildRollbackCommand(rangeItem, null)).toBe(
			"sudo snapper undochange 10..11",
		);
	});

	test("supports single-ID snapper rollbackRef via snapshotTools or numeric ID", () => {
		const singleIdItem = makeHistoryItem({ rollbackRef: "41" });
		expect(
			buildRollbackCommand(
				singleIdItem,
				makeCaps({ snapshotTools: ["snapper"], snapperConfig: "system" }),
			),
		).toBe("sudo snapper -c system undochange 41");

		expect(
			buildRollbackCommand(
				singleIdItem,
				makeCaps({ snapshotTools: ["snapper"], snapperConfig: null }),
			),
		).toBe("sudo snapper undochange 41");

		expect(buildRollbackCommand(singleIdItem, null)).toBe(
			"sudo snapper undochange 41",
		);
	});

	test("builds timeshift restore command when timeshift is configured or ref is non-numeric", () => {
		const tsItem = makeHistoryItem({ rollbackRef: "2026-04-01_12-00-00" });
		expect(
			buildRollbackCommand(
				tsItem,
				makeCaps({ snapshotTools: ["timeshift"], snapperConfig: null }),
			),
		).toBe("sudo timeshift --restore --snapshot '2026-04-01_12-00-00'");

		expect(
			buildRollbackCommand(
				tsItem,
				makeCaps({
					snapshotTools: ["snapper", "timeshift"],
					snapperConfig: "system",
				}),
			),
		).toBe("sudo timeshift --restore --snapshot '2026-04-01_12-00-00'");

		expect(buildRollbackCommand(tsItem, null)).toBe(
			"sudo timeshift --restore --snapshot '2026-04-01_12-00-00'",
		);
	});
});
