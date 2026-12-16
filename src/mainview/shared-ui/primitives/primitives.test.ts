import { describe, expect, test } from "bun:test";
import {
	getTabsListVariantClasses,
	getTabsTriggerVariantClasses,
	MOTION_TOKEN_DEFAULTS,
	resolveReducedMotion,
	SPRING_TRANSITION,
} from "./index";

describe("shared-ui primitives helpers & tokens", () => {
	test("exports canonical mechanical spring transition and motion token defaults", () => {
		expect(SPRING_TRANSITION).toEqual({
			type: "spring",
			stiffness: 420,
			damping: 36,
			mass: 0.9,
		});
		expect(MOTION_TOKEN_DEFAULTS.microMs).toBe(140);
		expect(MOTION_TOKEN_DEFAULTS.panelMs).toBe(220);
		expect(MOTION_TOKEN_DEFAULTS.numberMs).toBe(300);
		expect(MOTION_TOKEN_DEFAULTS.reducedMicroMs).toBe(0);
		expect(MOTION_TOKEN_DEFAULTS.reducedPanelMs).toBe(80);
		expect(MOTION_TOKEN_DEFAULTS.reducedNumberMs).toBe(0);
	});

	test("resolveReducedMotion honors explicit overrides over OS preference", () => {
		expect(resolveReducedMotion("on", false)).toBe(true);
		expect(resolveReducedMotion("on", true)).toBe(true);
		expect(resolveReducedMotion("off", true)).toBe(false);
		expect(resolveReducedMotion("off", false)).toBe(false);
		expect(resolveReducedMotion("auto", true)).toBe(true);
		expect(resolveReducedMotion("auto", false)).toBe(false);
		expect(resolveReducedMotion(undefined, true)).toBe(true);
		expect(resolveReducedMotion(undefined, false)).toBe(false);
	});

	test("Tabs variant helpers return distinct pill and underline classes with generous padding", () => {
		const pillList = getTabsListVariantClasses("pill");
		const underlineList = getTabsListVariantClasses("underline");
		expect(pillList).toContain("bg-[var(--surface-recessed)]");
		expect(underlineList).toContain("border-b");
		expect(pillList).not.toBe(underlineList);

		const pillTrigger = getTabsTriggerVariantClasses("pill");
		const underlineTrigger = getTabsTriggerVariantClasses("underline");
		expect(pillTrigger).toContain("px-3");
		expect(underlineTrigger).toContain("px-3.5");
	});
});
