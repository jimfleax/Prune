import { describe, expect, test } from "bun:test";
import {
	DENSITY_PREVIEW_ROWS,
	getMotionPreviewDescriptor,
	PRIVILEGE_TIMEOUT_OPTIONS,
	REDUCED_MOTION_OPTIONS,
	SETTINGS_TABS,
	TRASH_PURGE_OPTIONS,
} from "./settings-meta";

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
	});
});
