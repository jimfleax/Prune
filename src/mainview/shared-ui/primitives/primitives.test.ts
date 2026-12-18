/**
 * @file primitives.test.ts
 * @description Unit tests for CSS duration parsing, reduced-motion resolution, and tab/motion token helpers.
 * @architecture Tests pure helpers exported from `./index` using `bun:test` with mocked `document` and `getComputedStyle`.
 * @agent_note Restores global `document` and `getComputedStyle` in `afterEach` to avoid leaking DOM mocks across tests.
 */

import { afterEach, describe, expect, test } from "bun:test";
import {
	getTabsListVariantClasses,
	getTabsTriggerVariantClasses,
	MOTION_TOKEN_DEFAULTS,
	parseReducedMotionSetting,
	readCssDurationMs,
	resolveReducedMotion,
	resolveReducedMotionPrecedence,
	SPRING_TRANSITION,
} from "./index";

const originalDocument = globalThis.document;
const originalGetComputedStyle = globalThis.getComputedStyle;

function mockCssTokens(tokens: Record<string, string>) {
	(globalThis as unknown as { document: unknown }).document = {
		documentElement: {},
	};
	(globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle =
		() => ({
			getPropertyValue: (name: string) => tokens[name] ?? "",
		});
}

afterEach(() => {
	(globalThis as unknown as { document: unknown }).document = originalDocument;
	(globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle =
		originalGetComputedStyle;
});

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

	test("readCssDurationMs handles ms, seconds, unitless, missing DOM, and invalid tokens", () => {
		// Headless environment (no document) falls back cleanly.
		expect(readCssDurationMs("--duration-panel", 220)).toBe(220);

		// Document present without getComputedStyle falls back cleanly.
		(globalThis as unknown as { document: unknown }).document = {
			documentElement: {},
		};
		(globalThis as unknown as { getComputedStyle: unknown }).getComputedStyle =
			undefined;
		expect(readCssDurationMs("--duration-panel", 220)).toBe(220);

		mockCssTokens({
			"--duration-micro": " 140ms ",
			"--duration-zero": "0ms",
			"--duration-panel": "0.22s",
			"--duration-long": "1.5s",
			"--duration-unitless": "300",
			"--duration-empty": "   ",
			"--duration-neg": "-50ms",
			"--duration-neg-s": "-0.2s",
			"--duration-bad-unit": "100px",
			"--duration-keyword": "auto",
			"--duration-bare-ms": "ms",
			"--duration-bare-s": "s",
		});

		expect(readCssDurationMs("--duration-micro", 99)).toBe(140);
		expect(readCssDurationMs("--duration-zero", 99)).toBe(0);
		expect(readCssDurationMs("--duration-panel", 99)).toBe(220);
		expect(readCssDurationMs("--duration-long", 99)).toBe(1500);
		expect(readCssDurationMs("--duration-unitless", 99)).toBe(300);
		expect(readCssDurationMs("--duration-missing", 99)).toBe(99);
		expect(readCssDurationMs("--duration-empty", 99)).toBe(99);
		expect(readCssDurationMs("--duration-neg", 99)).toBe(99);
		expect(readCssDurationMs("--duration-neg-s", 99)).toBe(99);
		expect(readCssDurationMs("--duration-bad-unit", 99)).toBe(99);
		expect(readCssDurationMs("--duration-keyword", 99)).toBe(99);
		expect(readCssDurationMs("--duration-bare-ms", 99)).toBe(99);
		expect(readCssDurationMs("--duration-bare-s", 99)).toBe(99);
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

	test("resolveReducedMotionPrecedence prioritizes explicit > DOM attr > OS preference", () => {
		expect(parseReducedMotionSetting("on")).toBe("on");
		expect(parseReducedMotionSetting("off")).toBe("off");
		expect(parseReducedMotionSetting("auto")).toBe("auto");
		expect(parseReducedMotionSetting("invalid")).toBeUndefined();
		expect(parseReducedMotionSetting(undefined)).toBeUndefined();

		// Explicit setting wins over conflicting DOM attr and OS preference.
		expect(resolveReducedMotionPrecedence("off", "on", true)).toBe(false);
		expect(resolveReducedMotionPrecedence("on", "off", false)).toBe(true);
		expect(resolveReducedMotionPrecedence("auto", "on", true)).toBe(true);
		expect(resolveReducedMotionPrecedence("auto", "on", false)).toBe(false);

		// DOM attr wins when explicit setting is omitted.
		expect(resolveReducedMotionPrecedence(undefined, "on", false)).toBe(true);
		expect(resolveReducedMotionPrecedence(undefined, "off", true)).toBe(false);
		expect(resolveReducedMotionPrecedence(undefined, "auto", true)).toBe(true);
		expect(resolveReducedMotionPrecedence(undefined, "invalid", true)).toBe(
			true,
		);
		expect(resolveReducedMotionPrecedence(undefined, "invalid", false)).toBe(
			false,
		);
	});

	test("Tabs variant helpers preserve pill and underline structural invariants", () => {
		const pillList = getTabsListVariantClasses("pill");
		const underlineList = getTabsListVariantClasses("underline");
		expect(pillList).toContain("items-center");
		expect(pillList).toContain("gap-1");
		expect(pillList).toContain("bg-[var(--surface-recessed)]");
		expect(pillList).toContain("p-1");
		expect(pillList).not.toContain("border-b");

		expect(underlineList).toContain("items-center");
		expect(underlineList).toContain("gap-1");
		expect(underlineList).toContain("w-full");
		expect(underlineList).toContain("border-b");
		expect(underlineList).toContain("overflow-x-auto");
		expect(underlineList).not.toContain("bg-[var(--surface-recessed)]");
		expect(pillList).not.toBe(underlineList);

		const pillTrigger = getTabsTriggerVariantClasses("pill");
		const underlineTrigger = getTabsTriggerVariantClasses("underline");
		expect(pillTrigger).toContain("text-xs");
		expect(pillTrigger).toContain("rounded-[4px]");
		expect(pillTrigger).toContain("px-3");
		expect(pillTrigger).toContain("py-1.5");

		expect(underlineTrigger).toContain("text-xs");
		expect(underlineTrigger).toContain("px-3.5");
		expect(underlineTrigger).toContain("py-2.5");
		expect(underlineTrigger).not.toContain("rounded-[4px]");
		expect(pillTrigger).not.toBe(underlineTrigger);
	});
});
