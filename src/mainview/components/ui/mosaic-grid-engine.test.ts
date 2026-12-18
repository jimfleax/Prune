/**
 * @file mosaic-grid-engine.test.ts
 * @description Unit tests for `mosaic-grid-engine` geometry generation, noise sampling, LUTs, and caching.
 * @architecture Verifies mathematical parity with reference noise/color functions and memoization behavior in pure Bun.
 * @agent_note Run with `bun run test`; keep tests deterministic without DOM or Canvas 2D dependencies.
 */
import { describe, expect, test } from "bun:test";
import {
	buildMosaicGridGeometry,
	createNoiseRowCache,
	DARK_HOVER_PALETTE,
	DARK_REST_PALETTE,
	DARK_SHIMMER_PEAK,
	fastNegExp,
	getCachedMosaicGridGeometry,
	hash2,
	LIGHT_HOVER_PALETTE,
	LIGHT_REST_PALETTE,
	LIGHT_SHIMMER_PEAK,
	lerp,
	type MosaicGridConfig,
	type MosaicPreparedRipple,
	type MosaicRipple,
	PHASE_TO_LUT,
	prepareActiveRipples,
	type Rgb,
	RIPPLE_DURATION_SEC,
	resolveTileFillStyle,
	SHIMMER_LUT,
	SHIMMER_LUT_MASK,
	SHIMMER_REST_STEP_LUT,
	sampleSmoothNoiseRow,
	THEME_REST_LUTS,
	transferHoverValues,
} from "./mosaic-grid-engine";

function refSmoothNoise2(x: number, y: number): number {
	const ix = Math.floor(x);
	const iy = Math.floor(y);
	const fx = x - ix;
	const fy = y - iy;
	const ux = fx * fx * (3 - 2 * fx);
	const uy = fy * fy * (3 - 2 * fy);
	const a = hash2(ix, iy);
	const b = hash2(ix + 1, iy);
	const c = hash2(ix, iy + 1);
	const d = hash2(ix + 1, iy + 1);
	return a + (b - a) * ux + (c - a) * uy + (a - b - c + d) * ux * uy;
}

function refMixRgb(a: Rgb, b: Rgb, t: number): [number, number, number] {
	return [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
}

function parseRgbString(str: string): [number, number, number] {
	const match = /^rgb\((\d+),(\d+),(\d+)\)$/.exec(str);
	if (!match) {
		throw new Error(`Invalid rgb string: ${str}`);
	}
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

describe("mosaic-grid-engine parity, caching, and memoization", () => {
	test("buildMosaicGridGeometry produces exact tile coordinates, row spans, xDpr/yDpr, and circle slot with 4 corner tiles", () => {
		const cfg: MosaicGridConfig = {
			width: 1024,
			heightPx: 620,
			dpr: 1.5,
			tileSize: 20,
			tileGap: 2,
			topOffset: 8,
			curveDropPx: 115,
			slotShape: "circle",
			circleTopPx: 63,
			circleDiameterPx: 86,
			circlePaddingPx: 3,
		};

		const grid = buildMosaicGridGeometry(cfg);
		expect(grid.count).toBeGreaterThan(500);
		expect(grid.rowCount).toBeGreaterThan(10);
		expect(grid.xDpr.length).toBe(grid.count);
		expect(grid.rowStart.length).toBe(grid.rowCount);
		expect(grid.rowEnd.length).toBe(grid.rowCount);

		const pitch = cfg.tileSize + cfg.tileGap;
		const centerX = cfg.width / 2;
		const halfW = cfg.width * 0.5;
		const maxK = Math.ceil(halfW / pitch) + 1;
		const maxRow = Math.ceil((cfg.heightPx - cfg.topOffset) / pitch);
		const circleRadius = (cfg.circleDiameterPx ?? 0) / 2;
		const circleCenterY = (cfg.circleTopPx ?? 0) + circleRadius;
		const cutoutRadius = circleRadius + cfg.circlePaddingPx;

		let expectedCount = 0;
		for (let r = 0; r <= maxRow; r++) {
			const y = cfg.topOffset + r * pitch;
			if (y + cfg.tileSize > cfg.heightPx + 2) break;
			for (let k = -maxK; k <= maxK; k++) {
				const x = centerX + k * pitch - cfg.tileSize / 2;
				if (x + cfg.tileSize < -2 || x > cfg.width + 2) continue;

				const closestX = Math.max(x, Math.min(centerX, x + cfg.tileSize));
				const closestY = Math.max(y, Math.min(circleCenterY, y + cfg.tileSize));
				if (
					Math.hypot(closestX - centerX, closestY - circleCenterY) <
					cutoutRadius
				) {
					continue;
				}

				const tileCx = x + cfg.tileSize / 2;
				const dx = Math.min(1, Math.abs(tileCx - centerX) / halfW);
				const curveTopY = cfg.topOffset - 6 + cfg.curveDropPx * dx ** 2.5;
				if (y < curveTopY) continue;

				expect(grid.xDpr[expectedCount]).toBeCloseTo(x * 1.5, 3);
				expect(grid.yDpr[expectedCount]).toBeCloseTo(y * 1.5, 3);
				expect(grid.k[expectedCount]).toBe(k);
				expect(grid.r[expectedCount]).toBe(r);
				expect(grid.palIdx[expectedCount]).toBe(
					Math.min(2, Math.floor(hash2(k + 37, r - 19) * 3)),
				);
				expectedCount++;
			}
		}

		expect(grid.count).toBe(expectedCount);

		// Verify contiguous row spans partition [0, count) completely
		let covered = 0;
		for (let row = 0; row < grid.rowCount; row++) {
			const start = grid.rowStart[row] ?? 0;
			const end = grid.rowEnd[row] ?? 0;
			expect(start).toBe(covered);
			expect(end).toBeGreaterThan(start);
			covered = end;
		}
		expect(covered).toBe(grid.count);

		// Verify all 4 corner tiles adjacent to the central circle cutout exist
		const cornerCoords = [
			[-2, 2],
			[2, 2],
			[-2, 6],
			[2, 6],
		] as const;
		for (const [ck, cr] of cornerCoords) {
			let found = false;
			for (let i = 0; i < grid.count; i++) {
				if (grid.k[i] === ck && grid.r[i] === cr) {
					found = true;
					break;
				}
			}
			expect(found).toBe(true);
		}
	});

	test("getCachedMosaicGridGeometry memoizes identical configs and evicts oldest past capacity", () => {
		const baseCfg: MosaicGridConfig = {
			width: 901,
			heightPx: 601,
			dpr: 1,
			tileSize: 20,
			tileGap: 2,
			topOffset: 8,
			curveDropPx: 115,
			slotShape: "rect",
			circlePaddingPx: 6,
		};
		const g1 = getCachedMosaicGridGeometry(baseCfg);
		const g2 = getCachedMosaicGridGeometry({ ...baseCfg });
		expect(g1).toBe(g2);

		// Fill cache beyond MAX_GEOMETRY_CACHE_SIZE (4) to verify eviction cleanly
		for (let offset = 1; offset <= 5; offset++) {
			getCachedMosaicGridGeometry({ ...baseCfg, width: 901 + offset });
		}
		const rebuilt = getCachedMosaicGridGeometry(baseCfg);
		expect(rebuilt).not.toBe(g1);
		expect(rebuilt.count).toBe(g1.count);
	});

	test("transferHoverValues preserves active hover intensities across resize", () => {
		const baseCfg: MosaicGridConfig = {
			width: 800,
			heightPx: 500,
			dpr: 1,
			tileSize: 20,
			tileGap: 2,
			topOffset: 8,
			curveDropPx: 115,
			slotShape: "circle",
			circleTopPx: 63,
			circleDiameterPx: 86,
			circlePaddingPx: 3,
		};

		const geom1 = getCachedMosaicGridGeometry(baseCfg);
		const hover1 = new Float32Array(geom1.count);
		const targetIdx = Math.floor(geom1.count / 2);
		const targetK = geom1.k[targetIdx] ?? 0;
		const targetR = geom1.r[targetIdx] ?? 0;
		hover1[targetIdx] = 0.725;

		const geom2 = getCachedMosaicGridGeometry({
			...baseCfg,
			width: 960,
			heightPx: 560,
		});
		const transferred = transferHoverValues(geom1, hover1, true, geom2);
		expect(transferred.hasActiveHover).toBe(true);

		let foundHover = 0;
		for (let i = 0; i < geom2.count; i++) {
			if (geom2.k[i] === targetK && geom2.r[i] === targetR) {
				foundHover = transferred.hoverVals[i] ?? 0;
				break;
			}
		}
		expect(foundHover).toBeCloseTo(0.725, 4);
	});

	test("sampleSmoothNoiseRow matches uncached reference noise bit-for-bit across row jumps and cutouts", () => {
		const cache = createNoiseRowCache();
		for (let r = 0; r < 24; r++) {
			const ny = r * 0.16 - 2.13;
			const iy = Math.floor(ny);
			const fy = ny - iy;
			const uy = fy * fy * (3 - 2 * fy);
			for (let k = -18; k <= 18; k++) {
				// Skip arbitrary cutout coordinates to exercise cache discontinuities
				if (Math.abs(k) <= 1 && r >= 3 && r <= 5) continue;
				const nx = k * 0.16 + 3.47;
				const cachedVal = sampleSmoothNoiseRow(nx, iy, uy, cache);
				const refVal = refSmoothNoise2(nx, ny);
				expect(cachedVal).toBe(refVal);
			}
		}
	});

	test("SHIMMER_LUT, SHIMMER_REST_STEP_LUT, and fastNegExp stay within imperceptible tolerance of reference trig/exp", () => {
		for (let deg = 0; deg < 720; deg += 5) {
			const theta = (deg * Math.PI) / 180;
			const idx = ((theta * PHASE_TO_LUT) >>> 0) & SHIMMER_LUT_MASK;
			const approx = SHIMMER_LUT[idx] ?? 0;
			const exact = (0.5 + 0.5 * Math.sin(theta)) ** 2.4;
			expect(Math.abs(approx - exact)).toBeLessThan(0.002);

			const lutStep = SHIMMER_REST_STEP_LUT[idx] ?? 0;
			const refStep = Math.round(Math.min(1, exact * 0.55) * 256);
			expect(Math.abs(lutStep - refStep)).toBeLessThanOrEqual(1);
		}

		for (let x = 0; x < 9; x += 0.17) {
			expect(Math.abs(fastNegExp(x) - Math.exp(-x))).toBeLessThan(0.005);
		}
		expect(fastNegExp(9.5)).toBe(0);
	});

	test("resolveTileFillStyle and THEME_REST_LUTS match baseline RGB mixing within <= 1/255 across themes", () => {
		const rgbCache = new Map<number, string>();
		const themes = ["dark", "light"] as const;

		for (const theme of themes) {
			const restPal =
				theme === "light" ? LIGHT_REST_PALETTE : DARK_REST_PALETTE;
			const peakRgb =
				theme === "light" ? LIGHT_SHIMMER_PEAK : DARK_SHIMMER_PEAK;
			const hoverPal =
				theme === "light" ? LIGHT_HOVER_PALETTE : DARK_HOVER_PALETTE;

			for (let palIdx = 0; palIdx < 3; palIdx++) {
				for (const shimmer of [0, 0.25, 0.5, 0.75, 1]) {
					for (const rippleGlow of [0, 0.4, 0.9]) {
						for (const activeBoost of [0, 0.35, 0.95]) {
							if (rippleGlow > 0 && activeBoost < rippleGlow) continue;
							const colorStr = resolveTileFillStyle(
								theme,
								palIdx,
								shimmer,
								rippleGlow,
								activeBoost,
								rgbCache,
							);
							if (activeBoost === 0 && rippleGlow === 0) {
								const directLutStr =
									THEME_REST_LUTS[theme][palIdx as 0 | 1 | 2][
										Math.round(Math.min(1, shimmer * 0.55) * 256)
									];
								expect(directLutStr).toBeDefined();
								expect(colorStr).toBe(directLutStr ?? "");
							}

							const [r, g, b] = parseRgbString(colorStr);
							const restRgb = restPal[palIdx as 0 | 1 | 2];
							const hoverRgb = hoverPal[palIdx as 0 | 1 | 2];
							const shimmerRgb = refMixRgb(
								restRgb,
								peakRgb,
								Math.min(1, shimmer * 0.55 + rippleGlow * 0.45),
							);
							const refRgb = refMixRgb(shimmerRgb, hoverRgb, activeBoost * 0.9);

							expect(Math.abs(r - Math.round(refRgb[0]))).toBeLessThanOrEqual(
								1,
							);
							expect(Math.abs(g - Math.round(refRgb[1]))).toBeLessThanOrEqual(
								1,
							);
							expect(Math.abs(b - Math.round(refRgb[2]))).toBeLessThanOrEqual(
								1,
							);
						}
					}
				}
			}
		}
	});

	test("prepareActiveRipples prunes expired ripples and computes bounding radii cleanly", () => {
		const ripples: MosaicRipple[] = [
			{ x: 100, y: 100, startSec: 1.0 },
			{ x: 250, y: 200, startSec: 3.5 },
		];
		const prepared: MosaicPreparedRipple[] = [];
		const nowSec = 1.0 + RIPPLE_DURATION_SEC + 0.1;

		const active = prepareActiveRipples(ripples, prepared, nowSec);
		expect(ripples).toHaveLength(1);
		expect(active).toBe(0);

		const activeLater = prepareActiveRipples(ripples, prepared, 4.0);
		expect(activeLater).toBe(1);
		expect(prepared[0]?.age).toBeCloseTo(0.5, 5);
		expect(prepared[0]?.waveRadius).toBeCloseTo(145, 5);
		expect(prepared[0]?.maxRadius).toBeCloseTo(270, 5);
		expect(prepared[0]?.minRadiusSq).toBe(20 * 20);
		expect(prepared[0]?.maxRadiusSq).toBe(270 * 270);
	});

	test("buildMosaicGridGeometry carves rectangular and rounded hollows cleanly and distinguishes cache keys", () => {
		const baseCfg: MosaicGridConfig = {
			width: 1024,
			heightPx: 640,
			dpr: 1,
			tileSize: 20,
			tileGap: 2,
			topOffset: 8,
			curveDropPx: 115,
			slotShape: "circle",
			circleTopPx: 63,
			circleDiameterPx: 86,
			circlePaddingPx: 3,
		};

		const hollowCfg: MosaicGridConfig = {
			...baseCfg,
			hollows: [
				{
					x: 80,
					y: 220,
					width: 180,
					height: 120,
					radiusPx: 14,
					paddingPx: -4,
				},
				{
					x: 480,
					y: 220,
					width: 440,
					height: 300,
					radiusPx: 18,
					paddingPx: 0,
				},
			],
		};

		const fullGrid = getCachedMosaicGridGeometry(baseCfg);
		const carvedGrid = getCachedMosaicGridGeometry(hollowCfg);
		const carvedGridAgain = getCachedMosaicGridGeometry({
			...hollowCfg,
			hollows: hollowCfg.hollows?.map((h) => ({ ...h })),
		});

		expect(carvedGrid).toBe(carvedGridAgain);
		expect(carvedGrid).not.toBe(fullGrid);
		expect(carvedGrid.count).toBeLessThan(fullGrid.count);

		// Verify zero tiles remain inside the carved interior of either hollow
		for (let i = 0; i < carvedGrid.count; i++) {
			const tx = carvedGrid.xDpr[i] ?? 0;
			const ty = carvedGrid.yDpr[i] ?? 0;
			const cx = tx + 10;
			const cy = ty + 10;
			// Strictly inside first hollow (inset by paddingPx: -4, away from rounded corners)
			const inFirstInterior = cx > 104 && cx < 236 && cy > 244 && cy < 316;
			// Strictly inside second hollow (away from 18px rounded corners)
			const inSecondInterior = cx > 500 && cx < 900 && cy > 240 && cy < 500;
			expect(inFirstInterior).toBe(false);
			expect(inSecondInterior).toBe(false);
		}

		// Verify all 4 corner blocks of the rounded second hollow are preserved to form its stepped border radius
		const secondCornerCoords = [
			[-1, 10],
			[18, 10],
			[-1, 22],
			[18, 22],
		] as const;
		for (const [ck, cr] of secondCornerCoords) {
			let found = false;
			for (let i = 0; i < carvedGrid.count; i++) {
				if (carvedGrid.k[i] === ck && carvedGrid.r[i] === cr) {
					found = true;
					break;
				}
			}
			expect(found).toBe(true);
		}
	});

	test("getCachedMosaicGridGeometry supports base grid (slotCols: 0) and expanded centered circle cutouts", () => {
		const idleCfg: MosaicGridConfig = {
			width: 1024,
			heightPx: 560,
			dpr: 1,
			tileSize: 20,
			tileGap: 2,
			topOffset: 8,
			curveDropPx: 115,
			slotShape: "circle",
			circleTopPx: 63,
			circleDiameterPx: 86,
			circlePaddingPx: 3,
		};

		const baseCfg: MosaicGridConfig = {
			...idleCfg,
			slotShape: "rect",
			slotCols: 0,
			slotRows: 0,
			slotStartRow: 0,
			circleTopPx: undefined,
			circleDiameterPx: undefined,
		};

		const centeredCfg: MosaicGridConfig = {
			...idleCfg,
			circleTopPx: Math.round((560 - 128) / 2),
			circleDiameterPx: 128,
			circlePaddingPx: 5,
		};

		const idleGrid = getCachedMosaicGridGeometry(idleCfg);
		const baseGrid = getCachedMosaicGridGeometry(baseCfg);
		const centeredGrid = getCachedMosaicGridGeometry(centeredCfg);

		expect(baseGrid.count).toBeGreaterThan(idleGrid.count);
		expect(centeredGrid.count).toBeLessThan(baseGrid.count);

		// Verify centered expanded cutout clears center (512, 280) with radius 69px
		for (let i = 0; i < centeredGrid.count; i++) {
			const tx = centeredGrid.xDpr[i] ?? 0;
			const ty = centeredGrid.yDpr[i] ?? 0;
			const closestX = Math.max(tx, Math.min(512, tx + 20));
			const closestY = Math.max(ty, Math.min(280, ty + 20));
			expect(Math.hypot(closestX - 512, closestY - 280)).toBeGreaterThanOrEqual(
				69,
			);
		}
	});
});
