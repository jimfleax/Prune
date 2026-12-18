/**
 * @file SettingsPanel.test.ts
 * @description Unit tests for settings metadata, patch validation, tab resolution, and motion preview helpers.
 * @architecture Tests `settings-meta.ts` pure functions in Bun without rendering `SettingsPanel.tsx`.
 * @agent_note Run with `bun run test`; update expected option counts here if `settings-meta.ts` options change.
 */
import { describe, expect, test } from "bun:test";
import type {
	DatabaseMaintenanceStats,
	DiagnosticsExportResult,
	SettingsDto,
} from "#shared/schemas/system.ts";
import { SPRING_TRANSITION } from "../../shared-ui/primitives";
import {
	applySettingsPatch,
	createMotionPreviewState,
	DENSITY_PREVIEW_ROWS,
	getDatabaseActionDescriptors,
	getMotionBallAnimationSpec,
	getMotionPreviewDescriptor,
	MOTION_PREVIEW_BALL_SIZE_PX,
	PRIVILEGE_TIMEOUT_OPTIONS,
	REDUCED_MOTION_OPTIONS,
	resolveSettingsTab,
	SETTINGS_TABS,
	stepMotionPreview,
	TRASH_PURGE_OPTIONS,
	validateSettingsPatch,
} from "./settings-meta";

function makeSettings(overrides: Partial<SettingsDto> = {}): SettingsDto {
	return {
		theme: "dark",
		density: "comfortable",
		reducedMotion: "auto",
		privilegeLeaseTimeout: "10m",
		snapshotsDefaultOn: true,
		trashAutoPurge: "off",
		keepInTray: false,
		...overrides,
	};
}

function makeDbStats(
	overrides: Partial<DatabaseMaintenanceStats> = {},
): DatabaseMaintenanceStats {
	return {
		dbPath: "/tmp/prune-sandbox/prune.db",
		dbSizeBytes: 2048,
		walSizeBytes: 1024,
		jobCount: 12,
		logCount: 340,
		telemetryCount: 1200,
		historyCount: 8,
		trashCount: 3,
		...overrides,
	};
}

describe("Settings metadata & motion preview descriptor", () => {
	test("defines 3 distinct settings category tabs", () => {
		expect(SETTINGS_TABS.map((t) => t.id)).toEqual([
			"appearance",
			"security",
			"data",
		]);
		for (const tab of SETTINGS_TABS) {
			expect(tab.label.length).toBeGreaterThan(0);
			expect(tab.description.length).toBeGreaterThan(0);
		}
	});

	test("covers all selector option sets cleanly", () => {
		expect(REDUCED_MOTION_OPTIONS.map((o) => o.value)).toEqual([
			"auto",
			"on",
			"off",
		]);
		expect(PRIVILEGE_TIMEOUT_OPTIONS.map((o) => o.value)).toEqual([
			"after-task",
			"5m",
			"10m",
			"15m",
		]);
		expect(TRASH_PURGE_OPTIONS.map((o) => o.value)).toEqual([
			"off",
			"14d",
			"30d",
			"90d",
		]);
		expect(DENSITY_PREVIEW_ROWS.length).toBeGreaterThanOrEqual(4);
	});

	test("getMotionPreviewDescriptor reflects real motion & reduced tokens accurately", () => {
		const autoFull = getMotionPreviewDescriptor("auto", false);
		expect(autoFull.isReduced).toBe(false);
		expect(autoFull.effectiveLabel).toBe("Full Motion (Following OS)");
		expect(autoFull.panelMs).toBe(220);
		expect(autoFull.microMs).toBe(140);
		expect(autoFull.tokenSummary).toContain("spring 420/36");

		const autoReduced = getMotionPreviewDescriptor("auto", true);
		expect(autoReduced.isReduced).toBe(true);
		expect(autoReduced.effectiveLabel).toBe("Reduced (Following OS)");
		expect(autoReduced.panelMs).toBe(80);
		expect(autoReduced.microMs).toBe(0);
		expect(autoReduced.tokenSummary).toContain("panel 80ms");

		const forcedReduced = getMotionPreviewDescriptor("on", false);
		expect(forcedReduced.isReduced).toBe(true);
		expect(forcedReduced.effectiveLabel).toBe("Reduced (Forced)");

		const forcedFull = getMotionPreviewDescriptor("off", true);
		expect(forcedFull.isReduced).toBe(false);
		expect(forcedFull.effectiveLabel).toBe("Full Motion (Forced)");

		const measuredReduced = getMotionPreviewDescriptor("on", false, {
			panelMs: 65,
			microMs: 5,
			numberMs: 10,
		});
		expect(measuredReduced.panelMs).toBe(65);
		expect(measuredReduced.microMs).toBe(5);
		expect(measuredReduced.numberMs).toBe(10);
		expect(measuredReduced.tone).toBe("info");
		expect(measuredReduced.tokenSummary).toBe(
			"panel 65ms · micro 5ms · number 10ms",
		);
	});

	test("validateSettingsPatch and applySettingsPatch validate fields, reject invalid enums, and track changes", () => {
		const validRes = validateSettingsPatch({
			theme: "light",
			density: "compact",
			reducedMotion: "on",
			privilegeLeaseTimeout: "5m",
			snapshotsDefaultOn: false,
			trashAutoPurge: "30d",
			keepInTray: true,
			unknownExtra: "ignored",
		});
		expect(validRes.valid).toBe(true);
		expect(validRes.errors).toEqual([]);
		expect(validRes.patch).toEqual({
			theme: "light",
			density: "compact",
			reducedMotion: "on",
			privilegeLeaseTimeout: "5m",
			snapshotsDefaultOn: false,
			trashAutoPurge: "30d",
			keepInTray: true,
		});

		const invalidRes = validateSettingsPatch({
			theme: "solarized",
			density: "dense",
			reducedMotion: "always",
			privilegeLeaseTimeout: "99m",
			snapshotsDefaultOn: "yes",
			trashAutoPurge: "7d",
			keepInTray: 1,
		});
		expect(invalidRes.valid).toBe(false);
		expect(invalidRes.errors).toHaveLength(7);
		expect(invalidRes.patch).toEqual({});

		// Mixed patch applies only valid fields and reports errors for invalid ones.
		const current = makeSettings();
		const mixed = applySettingsPatch(current, {
			theme: "light",
			trashAutoPurge: "invalid",
		});
		expect(mixed.errors).toHaveLength(1);
		expect(mixed.changed).toBe(true);
		expect(mixed.next.theme).toBe("light");
		expect(mixed.next.trashAutoPurge).toBe("off");
		// Original object remains unmutated.
		expect(current.theme).toBe("dark");

		// No-op patch reports changed: false.
		const noop = applySettingsPatch(current, { theme: "dark" });
		expect(noop.changed).toBe(false);
		expect(noop.errors).toEqual([]);
	});

	test("resolveSettingsTab and getDatabaseActionDescriptors reflect loading, error, ready, and action states", () => {
		expect(resolveSettingsTab("appearance")).toBe("appearance");
		expect(resolveSettingsTab("security")).toBe("security");
		expect(resolveSettingsTab("data")).toBe("data");
		expect(resolveSettingsTab("unknown")).toBe("appearance");
		expect(resolveSettingsTab(undefined)).toBe("appearance");

		const loading = getDatabaseActionDescriptors({
			dbStats: null,
			dbStatsError: null,
			compacting: false,
			exportResult: null,
		});
		expect(loading.status).toBe("loading");
		expect(loading.totalDbBytes).toBeNull();
		expect(loading.totalDbLabel).toBeNull();
		expect(loading.statCards).toEqual([]);
		expect(loading.compactAction).toEqual({
			label: "Clean Up & Compact App Data",
			disabled: false,
			busy: false,
		});

		const errored = getDatabaseActionDescriptors({
			dbStats: null,
			dbStatsError: "SQLite locked",
			compacting: false,
			exportResult: null,
		});
		expect(errored.status).toBe("error");
		expect(errored.errorMessage).toBe("SQLite locked");

		const exportResult: DiagnosticsExportResult = {
			exportPath: "/tmp/prune-sandbox/diag.json",
			bytesWritten: 4096,
			exportedAt: 1000,
		};
		const ready = getDatabaseActionDescriptors({
			dbStats: makeDbStats(),
			dbStatsError: null,
			compacting: true,
			exportResult,
		});
		expect(ready.status).toBe("ready");
		expect(ready.totalDbBytes).toBe(3072);
		expect(ready.totalDbLabel).toBe("3.00 KB");
		expect(ready.statCards.map((c) => [c.label, c.value])).toEqual([
			["Tasks", "12"],
			["Logs", "340"],
			["Monitor points", "1200"],
			["History", "8"],
			["Trash items", "3"],
			["Temp journal", "1.00 KB"],
		]);
		expect(ready.compactAction).toEqual({
			label: "Compacting...",
			disabled: true,
			busy: true,
		});
		expect(ready.exportAction).toEqual({
			label: "Export Diagnostics Report",
			disabled: false,
			hasResult: true,
		});
	});

	test("motion preview state transitions and ball animation specs respond to replay and reduced-motion modes", () => {
		const s0 = createMotionPreviewState("auto");
		expect(s0).toEqual({ setting: "auto", atEnd: false, runCount: 0 });

		// Same setting is a no-op.
		const sSame = stepMotionPreview(s0, { type: "setting", setting: "auto" });
		expect(sSame).toBe(s0);

		// Changing setting advances position and runCount.
		const s1 = stepMotionPreview(s0, { type: "setting", setting: "on" });
		expect(s1).toEqual({ setting: "on", atEnd: true, runCount: 1 });

		// Replay toggles back to origin and increments runCount.
		const s2 = stepMotionPreview(s1, { type: "replay" });
		expect(s2).toEqual({ setting: "on", atEnd: false, runCount: 2 });

		const trackWidth = 216;
		const expectedTravel = trackWidth - MOTION_PREVIEW_BALL_SIZE_PX;

		const fullSpec = getMotionBallAnimationSpec(
			getMotionPreviewDescriptor("off", false),
			true,
			trackWidth,
			3,
		);
		expect(fullSpec.motionKey).toBe("motion");
		expect(fullSpec.initial).toBe(false);
		expect(fullSpec.animate).toEqual({ x: expectedTravel, opacity: 1 });
		expect(fullSpec.transition).toEqual(SPRING_TRANSITION);
		expect(fullSpec.endpointLabel).toBe("Target (B)");
		expect(fullSpec.tickTargetMs).toBe(220);

		const reducedSpec = getMotionBallAnimationSpec(
			getMotionPreviewDescriptor("on", false),
			false,
			10, // narrower than ball size -> clamps travelPx to 0
			4,
		);
		expect(reducedSpec.travelPx).toBe(0);
		expect(reducedSpec.motionKey).toBe("reduced-4");
		expect(reducedSpec.initial).toEqual({ x: 0, opacity: 0.35 });
		expect(reducedSpec.animate).toEqual({ x: 0, opacity: 1 });
		expect(reducedSpec.transition).toMatchObject({
			x: { duration: 0 },
			opacity: { duration: 0.08 },
		});
		expect(reducedSpec.endpointLabel).toBe("Origin (A)");
		expect(reducedSpec.tickTargetMs).toBe(0);
	});
});
