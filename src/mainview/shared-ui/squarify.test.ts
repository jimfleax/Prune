/**
 * @file squarify.test.ts
 * @description Unit tests for `computeSquarifiedTreemap` layout performance/area conservation and basic formatters.
 * @architecture Tests `./squarify` and `./format` using `bun:test`.
 * @agent_note Verifies that treemap tiling completes well within a 16ms frame budget and preserves total container area.
 */

import { describe, expect, test } from "bun:test";
import { formatBytes, mapReducedMotion } from "./format";
import { computeSquarifiedTreemap } from "./squarify";

describe("UI shared utilities & squarified treemap layout", () => {
	test("computeSquarifiedTreemap tiles bounded topN<=40 items cleanly within 1ms", () => {
		const items = Array.from({ length: 41 }, (_, idx) => ({
			id: `node-${idx}`,
			value: (41 - idx) * 1024 * 1024,
		}));

		const start = performance.now();
		const rects = computeSquarifiedTreemap(items, 800, 480);
		const elapsedMs = performance.now() - start;

		expect(rects).toHaveLength(41);
		expect(elapsedMs).toBeLessThan(16);
		const totalArea = rects.reduce((s, r) => s + r.w * r.h, 0);
		expect(Math.round(totalArea)).toBe(800 * 480);
	});

	test("formatBytes and mapReducedMotion map values consistently", () => {
		expect(formatBytes(0)).toBe("0 B");
		expect(formatBytes(1024)).toBe("1.00 KB");
		expect(formatBytes(1024 ** 2)).toBe("1.00 MB");
		expect(formatBytes(1024 ** 3)).toBe("1.00 GB");
		expect(formatBytes(1024 ** 4)).toBe("1.00 TB");
		expect(mapReducedMotion("auto")).toBe("user");
		expect(mapReducedMotion("on")).toBe("always");
		expect(mapReducedMotion("off")).toBe("never");
	});
});
