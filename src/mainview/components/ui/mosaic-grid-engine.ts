/**
 * @file mosaic-grid-engine.ts
 * @description Pure-math geometry builder, value-noise sampler, ripple solver, and color LUT engine for the mosaic background.
 * @architecture Headless computation engine in `src/mainview/components/ui/` consumed by `MosaicShaderBackground`.
 * @agent_note Zero DOM or React dependencies so it can be unit-tested in Bun; typed arrays are reused for 60fps canvas rendering.
 */
export type Rgb = readonly [number, number, number];
export type RgbTriplet = readonly [Rgb, Rgb, Rgb];
export type MosaicTheme = "dark" | "light";

interface MosaicSlotRectConfig {
	shape?: "rect";
	cols: number;
	rows: number;
	startRow: number;
}

interface MosaicSlotCircleConfig {
	shape: "circle";
	topPx: number;
	diameterPx: number;
	paddingPx?: number;
}

export type MosaicButtonSlotConfig =
	MosaicSlotRectConfig | MosaicSlotCircleConfig;

export interface MosaicHollowRect {
	x: number;
	y: number;
	width: number;
	height: number;
	radiusPx?: number;
	paddingPx?: number;
}

export interface MosaicGridConfig {
	width: number;
	heightPx: number;
	dpr?: number;
	tileSize: number;
	tileGap: number;
	topOffset: number;
	curveDropPx: number;
	slotShape: "rect" | "circle";
	slotCols?: number;
	slotRows?: number;
	slotStartRow?: number;
	circleTopPx?: number;
	circleDiameterPx?: number;
	circlePaddingPx: number;
	hollows?: readonly MosaicHollowRect[];
}

export interface MosaicGridGeometry {
	count: number;
	rowCount: number;
	minY: number;
	maxY: number;
	xDpr: Float32Array;
	yDpr: Float32Array;
	cx: Float32Array;
	k: Int16Array;
	r: Int16Array;
	noiseX: Float32Array;
	h: Float32Array;
	scaledSpeed: Float32Array;
	scaledPhase: Float32Array;
	palIdx: Uint8Array;
	rowStart: Uint16Array;
	rowEnd: Uint16Array;
	rowCy: Float32Array;
	rowNoiseY: Float32Array;
}

export interface MosaicRipple {
	x: number;
	y: number;
	startSec: number;
}

export interface MosaicPreparedRipple {
	x: number;
	y: number;
	waveRadius: number;
	fadeOut: number;
	age: number;
	minRadiusSq: number;
	maxRadiusSq: number;
	maxRadius: number;
}

export interface NoiseRowCache {
	ix: number;
	iy: number;
	a: number;
	b: number;
	c: number;
	d: number;
}

const HOVER_RADIUS = 90;
export const HOVER_RADIUS_SQ2 = 2 * HOVER_RADIUS * HOVER_RADIUS;
export const HOVER_CUTOFF_SQ = HOVER_RADIUS_SQ2 * 3.5;
export const HOVER_CUTOFF = Math.sqrt(HOVER_CUTOFF_SQ);

export const RIPPLE_DURATION_SEC = 1.6;
const RIPPLE_SPEED_PX = 290;
export const RIPPLE_RING_SIGMA_SQ2 = 2 * 30 * 30;
/** Distance past which exp(-d^2 / 1800) < 0.0002 (sub-1/255 alpha). */
const RIPPLE_MAX_BAND_PX = 125;

const LUT_STEPS = 256;
const SHIMMER_LUT_SIZE = 4096;
export const SHIMMER_LUT_MASK = SHIMMER_LUT_SIZE - 1;

const TWO_PI = Math.PI * 2;
export const PHASE_TO_LUT = SHIMMER_LUT_SIZE / TWO_PI;

const NEG_EXP_MAX = 9;
const NEG_EXP_LUT_SIZE = 1024;
const NEG_EXP_SCALE = (NEG_EXP_LUT_SIZE - 1) / NEG_EXP_MAX;

const MAX_RGB_CACHE_SIZE = 4096;
const MAX_GEOMETRY_CACHE_SIZE = 4;
const MAX_PATH_CACHE_SIZE = 16;

export const DARK_REST_PALETTE: RgbTriplet = [
	[217, 249, 157], // prune lime (#d9f99d)
	[190, 242, 100], // soft spring green (#bef264)
	[134, 239, 150], // pure soft leaf green
];

export const DARK_SHIMMER_PEAK: Rgb = [163, 230, 53]; // luminous lime-green (#a3e635)

export const DARK_HOVER_PALETTE: RgbTriplet = [
	[74, 222, 110], // vibrant green
	[34, 197, 84], // deeper green
	[22, 163, 64], // deep forest green
];

export const LIGHT_REST_PALETTE: RgbTriplet = [
	[217, 249, 157], // soft lime (#d9f99d)
	[190, 242, 100], // spring green (#bef264)
	[174, 238, 162], // soft pastel leaf green
];

export const LIGHT_SHIMMER_PEAK: Rgb = [74, 222, 110]; // vivid leaf green

export const LIGHT_HOVER_PALETTE: RgbTriplet = [
	[34, 197, 84], // deeper green
	[22, 163, 64], // emerald green
	[21, 128, 52], // deep forest green
];

export type ThemeRestLut = readonly [
	readonly string[],
	readonly string[],
	readonly string[],
];

function buildRestLut(palette: RgbTriplet, peak: Rgb): ThemeRestLut {
	const rows = [0, 1, 2].map((palIdx) => {
		const rest = palette[palIdx as 0 | 1 | 2];
		const entries: string[] = new Array(LUT_STEPS + 1);
		for (let i = 0; i <= LUT_STEPS; i++) {
			const t = i / LUT_STEPS;
			const r = Math.round(rest[0] + (peak[0] - rest[0]) * t);
			const g = Math.round(rest[1] + (peak[1] - rest[1]) * t);
			const b = Math.round(rest[2] + (peak[2] - rest[2]) * t);
			entries[i] = `rgb(${r},${g},${b})`;
		}
		return entries;
	});
	return [
		rows[0] as readonly string[],
		rows[1] as readonly string[],
		rows[2] as readonly string[],
	];
}

export const THEME_REST_LUTS: Record<MosaicTheme, ThemeRestLut> = {
	dark: buildRestLut(DARK_REST_PALETTE, DARK_SHIMMER_PEAK),
	light: buildRestLut(LIGHT_REST_PALETTE, LIGHT_SHIMMER_PEAK),
};

/**
 * Precomputed 4096-entry periodic shimmer curve LUT:
 * f(theta) = (0.5 + 0.5 * sin(theta))^2.4 plus its direct resting palette step.
 */
export const SHIMMER_LUT = new Float32Array(SHIMMER_LUT_SIZE);
export const SHIMMER_REST_STEP_LUT = new Uint16Array(SHIMMER_LUT_SIZE);
for (let i = 0; i < SHIMMER_LUT_SIZE; i++) {
	const theta = (i / SHIMMER_LUT_SIZE) * TWO_PI;
	const s = (0.5 + 0.5 * Math.sin(theta)) ** 2.4;
	SHIMMER_LUT[i] = s;
	SHIMMER_REST_STEP_LUT[i] = Math.round(Math.min(1, s * 0.55) * LUT_STEPS);
}

/** Precomputed e^(-x) LUT over [0, 9] for hover and ripple falloff curves. */
const NEG_EXP_LUT = new Float32Array(NEG_EXP_LUT_SIZE);
for (let i = 0; i < NEG_EXP_LUT_SIZE; i++) {
	NEG_EXP_LUT[i] = Math.exp(-(i / NEG_EXP_SCALE));
}

export function fastNegExp(x: number): number {
	if (x <= 0) return 1;
	if (x >= NEG_EXP_MAX) return 0;
	return NEG_EXP_LUT[(x * NEG_EXP_SCALE + 0.5) | 0] ?? 0;
}

export function hash2(x: number, y: number): number {
	const n = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
	return n - Math.floor(n);
}

export function createNoiseRowCache(): NoiseRowCache {
	return { ix: Number.NaN, iy: Number.NaN, a: 0, b: 0, c: 0, d: 0 };
}

export function resetNoiseRowCache(cache: NoiseRowCache): void {
	cache.ix = Number.NaN;
	cache.iy = Number.NaN;
}

/**
 * Sample 2D value noise given precomputed row interpolation weight `uy` and row
 * integer `iy`. Slides horizontally across integer X boundaries (`ix + 1`) to
 * reuse right-edge lattice hashes (`b -> a`, `d -> c`).
 */
export function sampleSmoothNoiseRow(
	nx: number,
	iy: number,
	uy: number,
	cache: NoiseRowCache,
): number {
	const ix = Math.floor(nx);
	if (iy !== cache.iy || (ix !== cache.ix && ix !== cache.ix + 1)) {
		cache.ix = ix;
		cache.iy = iy;
		cache.a = hash2(ix, iy);
		cache.b = hash2(ix + 1, iy);
		cache.c = hash2(ix, iy + 1);
		cache.d = hash2(ix + 1, iy + 1);
	} else if (ix === cache.ix + 1) {
		cache.ix = ix;
		cache.a = cache.b;
		cache.c = cache.d;
		cache.b = hash2(ix + 1, iy);
		cache.d = hash2(ix + 1, iy + 1);
	}
	const fx = nx - ix;
	const ux = fx * fx * (3 - 2 * fx);
	return (
		cache.a +
		(cache.b - cache.a) * ux +
		(cache.c - cache.a) * uy +
		(cache.a - cache.b - cache.c + cache.d) * ux * uy
	);
}

export function lerp(a: number, b: number, t: number): number {
	return a + (b - a) * t;
}

/**
 * Precompute every visible in-arch, outside-cutout tile grouped by contiguous
 * row spans, scaled coordinates (`x * dpr`, `y * dpr`), and scaled LUT phase rates.
 */
export function buildMosaicGridGeometry(
	cfg: MosaicGridConfig,
): MosaicGridGeometry {
	const dpr = cfg.dpr ?? 1;
	const pitch = cfg.tileSize + cfg.tileGap;
	const centerX = cfg.width / 2;
	const halfW = Math.max(cfg.width * 0.5, 1);
	const maxK = Math.ceil(halfW / pitch) + 1;
	const maxRow = Math.max(0, Math.ceil((cfg.heightPx - cfg.topOffset) / pitch));
	const maxTiles = Math.max(1, (maxRow + 1) * (2 * maxK + 1));

	const hasRectSlot =
		cfg.slotShape === "rect" &&
		cfg.slotCols !== undefined &&
		cfg.slotRows !== undefined &&
		cfg.slotStartRow !== undefined;
	const slotColsHalf = hasRectSlot ? ((cfg.slotCols ?? 0) - 1) / 2 : -1;
	const slotStartRow = cfg.slotStartRow ?? 0;
	const slotEndRow = hasRectSlot ? slotStartRow + (cfg.slotRows ?? 0) - 1 : -1;

	const hasCircleSlot =
		cfg.slotShape === "circle" &&
		cfg.circleTopPx !== undefined &&
		cfg.circleDiameterPx !== undefined;
	const circleRadius = hasCircleSlot ? (cfg.circleDiameterPx ?? 0) / 2 : 0;
	const circleCenterY = hasCircleSlot
		? (cfg.circleTopPx ?? 0) + circleRadius
		: 0;
	const circleCutoutRadius = circleRadius + cfg.circlePaddingPx;

	interface PreparedHollow {
		rx0: number;
		rx1: number;
		ry0: number;
		ry1: number;
		rounded: boolean;
	}

	const preparedHollows: PreparedHollow[] = [];
	if (cfg.hollows && cfg.hollows.length > 0) {
		for (const h of cfg.hollows) {
			if (h.width <= 0 || h.height <= 0) continue;
			const pad = h.paddingPx ?? 0;
			const rw = h.width + pad * 2;
			const rh = h.height + pad * 2;
			if (rw <= 0 || rh <= 0) continue;
			const rx0 = h.x - pad;
			const ry0 = h.y - pad;
			preparedHollows.push({
				rx0,
				rx1: rx0 + rw,
				ry0,
				ry1: ry0 + rh,
				rounded: (h.radiusPx ?? 0) > 0,
			});
		}
	}
	const rowHollows: PreparedHollow[] = [];

	const scratchXDpr = new Float32Array(maxTiles);
	const scratchYDpr = new Float32Array(maxTiles);
	const scratchCx = new Float32Array(maxTiles);
	const scratchK = new Int16Array(maxTiles);
	const scratchR = new Int16Array(maxTiles);
	const scratchNoiseX = new Float32Array(maxTiles);
	const scratchH = new Float32Array(maxTiles);
	const scratchScaledSpeed = new Float32Array(maxTiles);
	const scratchScaledPhase = new Float32Array(maxTiles);
	const scratchPalIdx = new Uint8Array(maxTiles);

	const maxRowSlots = maxRow + 1;
	const scratchRowStart = new Uint16Array(maxRowSlots);
	const scratchRowEnd = new Uint16Array(maxRowSlots);
	const scratchRowCy = new Float32Array(maxRowSlots);
	const scratchRowNoiseY = new Float32Array(maxRowSlots);

	let count = 0;
	let rowCount = 0;
	let minY = Number.POSITIVE_INFINITY;
	let maxY = 0;

	const halfTile = cfg.tileSize / 2;

	for (let r = 0; r <= maxRow; r++) {
		const y = cfg.topOffset + r * pitch;
		if (y + cfg.tileSize > cfg.heightPx + 2) break;

		const rowStartIdx = count;
		const rowCy = y + halfTile;

		rowHollows.length = 0;
		for (let hi = 0; hi < preparedHollows.length; hi++) {
			const h = preparedHollows[hi];
			if (h && rowCy >= h.ry0 && rowCy <= h.ry1) {
				rowHollows.push(h);
			}
		}

		for (let k = -maxK; k <= maxK; k++) {
			const x = centerX + k * pitch - halfTile;
			if (x + cfg.tileSize < -2 || x > cfg.width + 2) continue;

			if (
				hasRectSlot &&
				r >= slotStartRow &&
				r <= slotEndRow &&
				Math.abs(k) <= slotColsHalf + 0.01
			) {
				continue;
			}

			if (hasCircleSlot) {
				const closestX = Math.max(x, Math.min(centerX, x + cfg.tileSize));
				const closestY = Math.max(y, Math.min(circleCenterY, y + cfg.tileSize));
				if (
					Math.hypot(closestX - centerX, closestY - circleCenterY) <
					circleCutoutRadius
				) {
					continue;
				}
			}

			const tileCx = x + halfTile;

			if (rowHollows.length > 0) {
				let inHollow = false;
				for (let hi = 0; hi < rowHollows.length; hi++) {
					const h = rowHollows[hi];
					if (!h) continue;
					if (tileCx < h.rx0 || tileCx > h.rx1) continue;
					// Keep the 4 extreme corner tiles of rounded hollows so they exhibit a stepped border radius.
					if (h.rounded) {
						const isEdgeCol = tileCx - pitch < h.rx0 || tileCx + pitch > h.rx1;
						const isEdgeRow = rowCy - pitch < h.ry0 || rowCy + pitch > h.ry1;
						if (isEdgeCol && isEdgeRow) {
							continue;
						}
					}
					inHollow = true;
					break;
				}
				if (inHollow) continue;
			}

			const dx = Math.min(1, Math.abs(tileCx - centerX) / halfW);
			const curveTopY = cfg.topOffset - 6 + cfg.curveDropPx * dx ** 2.5;
			if (y < curveTopY) continue;

			const h = hash2(k, r);
			const hPhase = hash2(k * 7 + 13, r * 11 - 5);
			const hColor = hash2(k + 37, r - 19);

			scratchXDpr[count] = x * dpr;
			scratchYDpr[count] = y * dpr;
			scratchCx[count] = tileCx;
			scratchK[count] = k;
			scratchR[count] = r;
			scratchNoiseX[count] = k * 0.16;
			scratchH[count] = h;
			scratchScaledSpeed[count] = (1.25 + h * 1.65) * PHASE_TO_LUT;
			scratchScaledPhase[count] = hPhase * 62.8318 * PHASE_TO_LUT;
			scratchPalIdx[count] = Math.min(2, Math.floor(hColor * 3));

			if (y < minY) minY = y;
			if (y + cfg.tileSize > maxY) maxY = y + cfg.tileSize;
			count++;
		}

		if (count > rowStartIdx) {
			scratchRowStart[rowCount] = rowStartIdx;
			scratchRowEnd[rowCount] = count;
			scratchRowCy[rowCount] = rowCy;
			scratchRowNoiseY[rowCount] = r * 0.16;
			rowCount++;
		}
	}

	return {
		count,
		rowCount,
		minY: count > 0 ? minY : 0,
		maxY: count > 0 ? maxY : 0,
		xDpr: scratchXDpr.slice(0, count),
		yDpr: scratchYDpr.slice(0, count),
		cx: scratchCx.slice(0, count),
		k: scratchK.slice(0, count),
		r: scratchR.slice(0, count),
		noiseX: scratchNoiseX.slice(0, count),
		h: scratchH.slice(0, count),
		scaledSpeed: scratchScaledSpeed.slice(0, count),
		scaledPhase: scratchScaledPhase.slice(0, count),
		palIdx: scratchPalIdx.slice(0, count),
		rowStart: scratchRowStart.slice(0, rowCount),
		rowEnd: scratchRowEnd.slice(0, rowCount),
		rowCy: scratchRowCy.slice(0, rowCount),
		rowNoiseY: scratchRowNoiseY.slice(0, rowCount),
	};
}

const geometryCache = new Map<string, MosaicGridGeometry>();

function geometryCacheKey(cfg: MosaicGridConfig): string {
	const hollowsKey =
		cfg.hollows && cfg.hollows.length > 0
			? cfg.hollows
					.map(
						(h) =>
							`${h.x},${h.y},${h.width},${h.height},${h.radiusPx ?? 0},${h.paddingPx ?? 0}`,
					)
					.join(";")
			: "";
	return [
		cfg.width,
		cfg.heightPx,
		cfg.dpr ?? 1,
		cfg.tileSize,
		cfg.tileGap,
		cfg.topOffset,
		cfg.curveDropPx,
		cfg.slotShape,
		cfg.slotCols ?? "",
		cfg.slotRows ?? "",
		cfg.slotStartRow ?? "",
		cfg.circleTopPx ?? "",
		cfg.circleDiameterPx ?? "",
		cfg.circlePaddingPx,
		hollowsKey,
	].join("|");
}

/**
 * Memoized lookup for static grid geometry across tab switches, resizes back
 * to a recent size, and React 18 StrictMode double-mounts.
 */
export function getCachedMosaicGridGeometry(
	cfg: MosaicGridConfig,
): MosaicGridGeometry {
	const key = geometryCacheKey(cfg);
	const cached = geometryCache.get(key);
	if (cached) {
		// Refresh insertion order for lightweight LRU behavior
		geometryCache.delete(key);
		geometryCache.set(key, cached);
		return cached;
	}

	const built = buildMosaicGridGeometry(cfg);
	if (geometryCache.size >= MAX_GEOMETRY_CACHE_SIZE) {
		const oldestKey = geometryCache.keys().next().value;
		if (oldestKey !== undefined) {
			geometryCache.delete(oldestKey);
		}
	}
	geometryCache.set(key, built);
	return built;
}

/**
 * Transfer active pointer hover decays across a grid rebuild so hover fade
 * never pops on window resize.
 */
export function transferHoverValues(
	prevGeometry: MosaicGridGeometry | null,
	prevHoverVals: Float32Array | null,
	hasActiveHover: boolean,
	nextGeometry: MosaicGridGeometry,
): { hoverVals: Float32Array; hasActiveHover: boolean } {
	const nextHoverVals = new Float32Array(nextGeometry.count);
	if (!hasActiveHover || !prevGeometry || !prevHoverVals) {
		return { hoverVals: nextHoverVals, hasActiveHover: false };
	}

	const lookup = new Map<number, number>();
	for (let i = 0; i < prevGeometry.count; i++) {
		const val = prevHoverVals[i] ?? 0;
		if (val > 0.002) {
			const packedCoord =
				((prevGeometry.k[i] ?? 0) + 16384) * 32768 +
				((prevGeometry.r[i] ?? 0) + 16384);
			lookup.set(packedCoord, val);
		}
	}

	if (lookup.size === 0) {
		return { hoverVals: nextHoverVals, hasActiveHover: false };
	}

	let nextActive = false;
	for (let i = 0; i < nextGeometry.count; i++) {
		const packedCoord =
			((nextGeometry.k[i] ?? 0) + 16384) * 32768 +
			((nextGeometry.r[i] ?? 0) + 16384);
		const val = lookup.get(packedCoord) ?? 0;
		if (val > 0.002) {
			nextHoverVals[i] = val;
			nextActive = true;
		}
	}

	return { hoverVals: nextHoverVals, hasActiveHover: nextActive };
}

/**
 * Filter active ripples in-place and precompute invariant per-frame ring geometry
 * once before scanning rows/tiles.
 */
export function prepareActiveRipples(
	ripples: MosaicRipple[],
	outPrepared: MosaicPreparedRipple[],
	t: number,
): number {
	while (
		ripples.length > 0 &&
		ripples[0] &&
		t - ripples[0].startSec > RIPPLE_DURATION_SEC
	) {
		ripples.shift();
	}

	let activeCount = 0;
	for (let i = 0; i < ripples.length; i++) {
		const rp = ripples[i];
		if (!rp) continue;
		const age = t - rp.startSec;
		if (age < 0 || age > RIPPLE_DURATION_SEC) continue;

		const waveRadius = age * RIPPLE_SPEED_PX;
		const minR = Math.max(0, waveRadius - RIPPLE_MAX_BAND_PX);
		const maxR = waveRadius + RIPPLE_MAX_BAND_PX;
		const fadeOut = (1 - age / RIPPLE_DURATION_SEC) ** 1.6;

		let slot = outPrepared[activeCount];
		if (!slot) {
			slot = {
				x: 0,
				y: 0,
				waveRadius: 0,
				fadeOut: 0,
				age: 0,
				minRadiusSq: 0,
				maxRadiusSq: 0,
				maxRadius: 0,
			};
			outPrepared[activeCount] = slot;
		}
		slot.x = rp.x;
		slot.y = rp.y;
		slot.waveRadius = waveRadius;
		slot.fadeOut = fadeOut;
		slot.age = age;
		slot.minRadiusSq = minR * minR;
		slot.maxRadiusSq = maxR * maxR;
		slot.maxRadius = maxR;
		activeCount++;
	}

	return activeCount;
}

/**
 * Resolve a CSS rgb(...) string for an interactive tile without heap array
 * allocation using scalar arithmetic and a bounded packed-int cache.
 */
export function resolveBoostedTileFillStyle(
	theme: MosaicTheme,
	palIdx: number,
	shimmer: number,
	rippleGlow: number,
	activeBoost: number,
	rgbCache: Map<number, string>,
): string {
	const safeIdx = Math.min(2, Math.max(0, palIdx)) as 0 | 1 | 2;
	const restPalette =
		theme === "light" ? LIGHT_REST_PALETTE : DARK_REST_PALETTE;
	const peakRgb = theme === "light" ? LIGHT_SHIMMER_PEAK : DARK_SHIMMER_PEAK;
	const hoverPalette =
		theme === "light" ? LIGHT_HOVER_PALETTE : DARK_HOVER_PALETTE;

	const restRgb = restPalette[safeIdx];
	const hoverRgb = hoverPalette[safeIdx];
	const shimmerMix = Math.min(1, shimmer * 0.55 + rippleGlow * 0.45);
	const boostMix = activeBoost * 0.9;

	const sr = restRgb[0] + (peakRgb[0] - restRgb[0]) * shimmerMix;
	const sg = restRgb[1] + (peakRgb[1] - restRgb[1]) * shimmerMix;
	const sb = restRgb[2] + (peakRgb[2] - restRgb[2]) * shimmerMix;

	const r = Math.round(sr + (hoverRgb[0] - sr) * boostMix);
	const g = Math.round(sg + (hoverRgb[1] - sg) * boostMix);
	const b = Math.round(sb + (hoverRgb[2] - sb) * boostMix);

	const packed = (r << 16) | (g << 8) | b;
	let cached = rgbCache.get(packed);
	if (!cached) {
		if (rgbCache.size >= MAX_RGB_CACHE_SIZE) {
			rgbCache.clear();
		}
		cached = `rgb(${r},${g},${b})`;
		rgbCache.set(packed, cached);
	}
	return cached;
}

/**
 * Backward-compatible color resolver used by both interactive hot paths and tests.
 */
export function resolveTileFillStyle(
	theme: MosaicTheme,
	palIdx: number,
	shimmer: number,
	rippleGlow: number,
	activeBoost: number,
	rgbCache: Map<number, string>,
): string {
	const safeIdx = Math.min(2, Math.max(0, palIdx)) as 0 | 1 | 2;
	if (activeBoost <= 0 && rippleGlow <= 0) {
		const shimmerMix = Math.min(1, shimmer * 0.55);
		const step = Math.round(shimmerMix * LUT_STEPS);
		return THEME_REST_LUTS[theme][safeIdx][step] ?? "rgb(217,249,157)";
	}
	return resolveBoostedTileFillStyle(
		theme,
		safeIdx,
		shimmer,
		rippleGlow,
		activeBoost,
		rgbCache,
	);
}

const pathCache = new Map<string, Path2D>();

/**
 * Create and memoize a single reusable rounded-square geometry at (0, 0)
 * using arcTo for consistent rasterization across WebKitGTK/Cairo and browsers.
 */
export function getCachedRoundedTilePath(size: number, radius: number): Path2D {
	const key = `${size}:${radius}`;
	const existing = pathCache.get(key);
	if (existing) {
		pathCache.delete(key);
		pathCache.set(key, existing);
		return existing;
	}

	const path = new Path2D();
	const r = Math.min(radius, size / 2);
	path.moveTo(r, 0);
	path.lineTo(size - r, 0);
	path.arcTo(size, 0, size, r, r);
	path.lineTo(size, size - r);
	path.arcTo(size, size, size - r, size, r);
	path.lineTo(r, size);
	path.arcTo(0, size, 0, size - r, r);
	path.lineTo(0, r);
	path.arcTo(0, 0, r, 0, r);
	path.closePath();

	if (pathCache.size >= MAX_PATH_CACHE_SIZE) {
		const oldest = pathCache.keys().next().value;
		if (oldest !== undefined) {
			pathCache.delete(oldest);
		}
	}
	pathCache.set(key, path);
	return path;
}
