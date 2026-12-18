/**
 * @file BootScreen.test.ts
 * @description Unit tests verifying boot-screen tile geometry and boot completion gating logic.
 * @architecture Tests pure constants and `canCompleteBoot` exported from `./BootScreen` using `bun:test`.
 * @agent_note Update expected pitch/hold constants here if boot animation timing or tile dimensions change in `BootScreen.tsx`.
 */

import { describe, expect, test } from "bun:test";
import {
	BOOT_FORMED_POSITIONS,
	BOOT_LINED_UP_POSITIONS,
	BOOT_POST_FORM_HOLD_MS,
	BOOT_TILE_PITCH_PX,
	canCompleteBoot,
} from "./BootScreen";

describe("BootScreen geometry & completion gating", () => {
	test("starts with all three squares and gear lined up horizontally", () => {
		const [first, second, third, fourth] = [
			BOOT_LINED_UP_POSITIONS.topLeft,
			BOOT_LINED_UP_POSITIONS.bottomLeft,
			BOOT_LINED_UP_POSITIONS.topRight,
			BOOT_LINED_UP_POSITIONS.gear,
		] as const;
		for (const item of [first, second, third, fourth]) {
			expect(item.y).toBe(0);
		}
		expect(second.x - first.x).toBe(BOOT_TILE_PITCH_PX);
		expect(third.x - second.x).toBe(BOOT_TILE_PITCH_PX);
		expect(fourth.x - third.x).toBe(BOOT_TILE_PITCH_PX);
	});

	test("rearranges into a P (two stacked left, one top-right) with gear bottom-right", () => {
		// Left column stacked vertically
		expect(BOOT_FORMED_POSITIONS.topLeft.x).toBe(
			BOOT_FORMED_POSITIONS.bottomLeft.x,
		);
		expect(
			BOOT_FORMED_POSITIONS.bottomLeft.y - BOOT_FORMED_POSITIONS.topLeft.y,
		).toBe(BOOT_TILE_PITCH_PX);

		// Top-right square sits to the right of top-left square
		expect(BOOT_FORMED_POSITIONS.topRight.y).toBe(
			BOOT_FORMED_POSITIONS.topLeft.y,
		);
		expect(
			BOOT_FORMED_POSITIONS.topRight.x - BOOT_FORMED_POSITIONS.topLeft.x,
		).toBe(BOOT_TILE_PITCH_PX);

		// Gear sits to the right of bottom-left square
		expect(BOOT_FORMED_POSITIONS.gear.y).toBe(
			BOOT_FORMED_POSITIONS.bottomLeft.y,
		);
		expect(
			BOOT_FORMED_POSITIONS.gear.x - BOOT_FORMED_POSITIONS.bottomLeft.x,
		).toBe(BOOT_TILE_PITCH_PX);
	});

	test("holds 1.3s after forming and only completes once capabilities load", () => {
		expect(BOOT_POST_FORM_HOLD_MS).toBe(1300);
		expect(canCompleteBoot(false, false)).toBe(false);
		expect(canCompleteBoot(false, true)).toBe(false);
		expect(canCompleteBoot(true, false)).toBe(false);
		expect(canCompleteBoot(true, true)).toBe(true);
	});
});
