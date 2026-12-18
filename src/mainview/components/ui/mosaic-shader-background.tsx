/**
 * @file mosaic-shader-background.tsx
 * @description Interactive Canvas 2D mosaic background component with pointer hover, click ripples, and cutout hollows.
 * @architecture React wrapper around `mosaic-grid-engine.ts` used by `OverviewPanel` to render the hero backdrop.
 * @agent_note Respects `prefers-reduced-motion` and `data-reduced-motion`; exposes `emitRipple` via `MosaicShaderHandle`.
 */
"use client";

import * as React from "react";
import {
	createNoiseRowCache,
	fastNegExp,
	getCachedMosaicGridGeometry,
	getCachedRoundedTilePath,
	HOVER_CUTOFF,
	HOVER_CUTOFF_SQ,
	HOVER_RADIUS_SQ2,
	lerp,
	type MosaicButtonSlotConfig,
	type MosaicGridGeometry,
	type MosaicHollowRect,
	type MosaicPreparedRipple,
	type MosaicRipple,
	type MosaicTheme,
	prepareActiveRipples,
	RIPPLE_RING_SIGMA_SQ2,
	resetNoiseRowCache,
	resolveBoostedTileFillStyle,
	SHIMMER_LUT,
	SHIMMER_LUT_MASK,
	SHIMMER_REST_STEP_LUT,
	sampleSmoothNoiseRow,
	THEME_REST_LUTS,
	transferHoverValues,
} from "./mosaic-grid-engine";

/*
 * Mosaic Shader Background: transparent Canvas 2D mosaic of whole rounded
 * squares in soft Prune greens separated by crisp 2px gaps. Tiles form a
 * curved arch and leave a clean cutout for the central hero button without
 * overlaying any boxes underneath it.
 */

type MosaicScene = "mosaic" | "prism" | "waves";
type MosaicAccent = "ice" | "ember" | "lime";

export interface MosaicShaderHandle {
	emitRipple: (xPx?: number, yPx?: number) => void;
}

interface MosaicShaderBackgroundProps {
	/** Kept for API compatibility with shadcn mosaic variants. */
	scene?: MosaicScene;
	/** Kept for API compatibility with shadcn mosaic variants. */
	accent?: MosaicAccent;
	/** Smoothly deepens tiles near the pointer. */
	interactive?: boolean;
	/** Square tile side length in CSS pixels. */
	tileSize?: number;
	/** Gap between adjacent squares in CSS pixels (1-2px). */
	tileGap?: number;
	/** Corner radius of each whole square in CSS pixels. */
	tileRadius?: number;
	/** Top margin of row 0 in CSS pixels. */
	topOffset?: number;
	/** Vertical drop from center peak to side edges in CSS pixels. */
	curveDropPx?: number;
	/** Optional carved-out slot (aligned to grid rows/cols or circular cutout). */
	buttonSlot?: MosaicButtonSlotConfig;
	/** Optional explicit rectangular/rounded hollows in addition to `[data-mosaic-hollow]` children. */
	hollows?: readonly MosaicHollowRect[];
	/** Must be a definite length or "auto". */
	height?: string;
	children?: React.ReactNode;
	className?: string;
}

const useIsoLayoutEffect =
	typeof window !== "undefined" ? React.useLayoutEffect : React.useEffect;

function useReducedMotion() {
	const [reduced, setReduced] = React.useState(false);
	useIsoLayoutEffect(() => {
		if (typeof matchMedia !== "function") return;
		const mq = matchMedia("(prefers-reduced-motion: reduce)");
		const readOverride = () => {
			if (typeof document === "undefined") return mq.matches;
			const setting = document.documentElement.dataset.reducedMotion;
			if (setting === "on") return true;
			if (setting === "off") return false;
			return mq.matches;
		};
		const on = () => setReduced(readOverride());
		on();
		mq.addEventListener("change", on);
		const observer =
			typeof MutationObserver !== "undefined" && typeof document !== "undefined"
				? new MutationObserver(on)
				: null;
		if (observer && typeof document !== "undefined") {
			observer.observe(document.documentElement, {
				attributes: true,
				attributeFilter: ["data-reduced-motion"],
			});
		}
		return () => {
			mq.removeEventListener("change", on);
			observer?.disconnect();
		};
	}, []);
	return reduced;
}

function useDocumentTheme(): MosaicTheme {
	const [theme, setTheme] = React.useState<MosaicTheme>(() => {
		if (typeof document === "undefined") return "dark";
		return document.documentElement.dataset.theme === "light"
			? "light"
			: "dark";
	});

	useIsoLayoutEffect(() => {
		if (typeof document === "undefined") return;
		const read = () => {
			setTheme(
				document.documentElement.dataset.theme === "light" ? "light" : "dark",
			);
		};
		read();
		const observer = new MutationObserver(read);
		observer.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme"],
		});
		return () => observer.disconnect();
	}, []);

	return theme;
}

function areHollowsEqual(
	a: readonly MosaicHollowRect[],
	b: readonly MosaicHollowRect[],
): boolean {
	if (a.length !== b.length) return false;
	for (let i = 0; i < a.length; i++) {
		const ha = a[i];
		const hb = b[i];
		if (
			!ha ||
			!hb ||
			ha.x !== hb.x ||
			ha.y !== hb.y ||
			ha.width !== hb.width ||
			ha.height !== hb.height ||
			(ha.radiusPx ?? 0) !== (hb.radiusPx ?? 0) ||
			(ha.paddingPx ?? 0) !== (hb.paddingPx ?? 0)
		) {
			return false;
		}
	}
	return true;
}

const MosaicShaderBackgroundImpl = React.forwardRef<
	MosaicShaderHandle,
	MosaicShaderBackgroundProps
>(function MosaicShaderBackground(
	{
		interactive = true,
		tileSize = 20,
		tileGap = 2,
		tileRadius = 5,
		topOffset = 8,
		curveDropPx = 120,
		buttonSlot,
		hollows,
		height = "auto",
		children,
		className,
	},
	ref,
) {
	const reduced = useReducedMotion();
	const theme = useDocumentTheme();

	const rootRef = React.useRef<HTMLDivElement | null>(null);
	const themeRef = React.useRef<MosaicTheme>(theme);
	const reducedRef = React.useRef<boolean>(reduced);
	const hollowsPropRef = React.useRef<readonly MosaicHollowRect[] | undefined>(
		hollows,
	);
	const triggerRenderRef = React.useRef<(() => void) | null>(null);
	const rebuildHollowsRef = React.useRef<(() => void) | null>(null);
	const onCircleTargetChangeRef = React.useRef<(() => void) | null>(null);
	const emitRippleImplRef = React.useRef<
		((xPx?: number, yPx?: number) => void) | null
	>(null);

	const pointerRef = React.useRef({
		x: -9999,
		y: -9999,
		active: false,
	});
	const ripplesRef = React.useRef<MosaicRipple[]>([]);

	const slotShape = buttonSlot?.shape ?? "rect";
	const slotCols =
		buttonSlot && buttonSlot.shape !== "circle" ? buttonSlot.cols : undefined;
	const slotRows =
		buttonSlot && buttonSlot.shape !== "circle" ? buttonSlot.rows : undefined;
	const slotStartRowProp =
		buttonSlot && buttonSlot.shape !== "circle"
			? buttonSlot.startRow
			: undefined;
	const circleTopPx =
		buttonSlot?.shape === "circle" ? buttonSlot.topPx : undefined;
	const circleDiameterPx =
		buttonSlot?.shape === "circle" ? buttonSlot.diameterPx : undefined;
	const circlePaddingPx =
		buttonSlot?.shape === "circle" ? (buttonSlot.paddingPx ?? 6) : 6;

	const circleTargetRef = React.useRef<{
		topPx: number;
		diameterPx: number;
		paddingPx: number;
	} | null>(
		slotShape === "circle" &&
			circleTopPx !== undefined &&
			circleDiameterPx !== undefined
			? {
					topPx: circleTopPx,
					diameterPx: circleDiameterPx,
					paddingPx: circlePaddingPx,
				}
			: null,
	);

	React.useImperativeHandle(
		ref,
		() => ({
			emitRipple: (xPx?: number, yPx?: number) => {
				emitRippleImplRef.current?.(xPx, yPx);
			},
		}),
		[],
	);

	// Sync theme & reduced-motion changes without tearing down canvas or observers.
	React.useEffect(() => {
		const themeChanged = themeRef.current !== theme;
		const reducedChanged = reducedRef.current !== reduced;
		themeRef.current = theme;
		reducedRef.current = reduced;
		if (reduced && reducedChanged) {
			pointerRef.current.active = false;
			ripplesRef.current = [];
			onCircleTargetChangeRef.current?.();
		}
		if (themeChanged || reducedChanged) {
			triggerRenderRef.current?.();
		}
	}, [theme, reduced]);

	React.useEffect(() => {
		hollowsPropRef.current = hollows;
		rebuildHollowsRef.current?.();
	}, [hollows]);

	React.useEffect(() => {
		circleTargetRef.current =
			slotShape === "circle" &&
			circleTopPx !== undefined &&
			circleDiameterPx !== undefined
				? {
						topPx: circleTopPx,
						diameterPx: circleDiameterPx,
						paddingPx: circlePaddingPx,
					}
				: null;
		onCircleTargetChangeRef.current?.();
	}, [slotShape, circleTopPx, circleDiameterPx, circlePaddingPx]);

	React.useEffect(() => {
		const root = rootRef.current;
		if (!root) return;

		const canvas = document.createElement("canvas");
		canvas.className =
			"msb-canvas pointer-events-none absolute inset-0 z-0 block h-full w-full max-w-none";
		canvas.setAttribute("aria-hidden", "true");
		root.prepend(canvas);

		const ctx = canvas.getContext("2d", { alpha: true });
		if (!ctx) {
			canvas.remove();
			return;
		}

		const tilePath = getCachedRoundedTilePath(tileSize, tileRadius);
		const rgbCache = new Map<number, string>();
		const noiseCache = createNoiseRowCache();
		const preparedRipples: MosaicPreparedRipple[] = [];
		const rowRippleIdx = new Int32Array(6);
		const rowRippleDySq = new Float32Array(6);

		let geometry: MosaicGridGeometry | null = null;
		let activeHollows: MosaicHollowRect[] = [];
		let hoverVals: Float32Array = new Float32Array(0);
		let hasActiveHover = false;

		const initialCircle = circleTargetRef.current;
		let animCircleCenterY = initialCircle
			? initialCircle.topPx + initialCircle.diameterPx / 2
			: 0;
		let animCircleCutoutR = initialCircle
			? initialCircle.diameterPx / 2 + initialCircle.paddingPx
			: 0;
		let isCircleAnimating = false;
		let lastAnimNow = performance.now();

		let width = 0;
		let heightPx = 0;
		let dpr = 1;
		let rectLeft = 0;
		let rectTop = 0;
		let rectDirty = true;
		let dirty = true;
		let visible = true;
		let destroyed = false;
		let raf = 0;

		const startTime = performance.now();
		const halfTile = tileSize / 2;

		const ensureRect = () => {
			if (rectDirty) {
				const rect = root.getBoundingClientRect();
				rectLeft = rect.left;
				rectTop = rect.top;
				rectDirty = false;
			}
		};

		const drawFrame = (now: number) => {
			if (!geometry || geometry.count === 0) return;

			const currentTheme = themeRef.current;
			const isReduced = reducedRef.current;
			const isLight = currentTheme === "light";
			const restThemeLut = THEME_REST_LUTS[currentTheme];

			ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
			const clearY = Math.max(0, Math.floor(geometry.minY) - 1);
			const clearH = Math.min(heightPx, Math.ceil(geometry.maxY) + 1) - clearY;
			if (clearH > 0) {
				ctx.clearRect(0, clearY, width, clearH);
			}

			const t = isReduced ? 8.0 : (now - startTime) / 1000;
			const tNoiseX = t * 0.18;
			const tNoiseY = t * 0.14;

			const dt = Math.min(0.05, Math.max(0.001, (now - lastAnimNow) / 1000));
			lastAnimNow = now;

			const circleTarget = circleTargetRef.current;
			let shouldSnapSettledCircle = false;
			if (isCircleAnimating && circleTarget && !isReduced) {
				const targetCenterY = circleTarget.topPx + circleTarget.diameterPx / 2;
				const targetCutoutR =
					circleTarget.diameterPx / 2 + circleTarget.paddingPx;
				const damp = 1 - Math.exp(-dt * 14);
				animCircleCenterY += (targetCenterY - animCircleCenterY) * damp;
				animCircleCutoutR += (targetCutoutR - animCircleCutoutR) * damp;
				if (
					Math.abs(targetCenterY - animCircleCenterY) < 0.35 &&
					Math.abs(targetCutoutR - animCircleCutoutR) < 0.35
				) {
					animCircleCenterY = targetCenterY;
					animCircleCutoutR = targetCutoutR;
					isCircleAnimating = false;
					shouldSnapSettledCircle = true;
				}
			}
			const applyDynamicCircle =
				isCircleAnimating && circleTarget !== null && !isReduced;
			const centerX = width / 2;

			const ptr = pointerRef.current;
			const ptrX = ptr.x;
			const ptrY = ptr.y;
			const checkHover = !isReduced && ptr.active;

			const ripples = ripplesRef.current;
			const activeRipples =
				!isReduced && ripples.length > 0
					? prepareActiveRipples(ripples, preparedRipples, t)
					: 0;

			const {
				rowCount,
				xDpr,
				yDpr,
				cx: cxArr,
				noiseX: noiseXArr,
				h: hArr,
				scaledSpeed,
				scaledPhase,
				palIdx: palIdxArr,
				rowStart,
				rowEnd,
				rowCy,
				rowNoiseY,
			} = geometry;

			const canSkipHoverLoop = !checkHover && !hasActiveHover;
			let nextHasActiveHover = false;
			let lastFillStyle = "";

			resetNoiseRowCache(noiseCache);

			const alphaOffset = isLight ? 0.26 : 0.08;
			const alphaSpan = isLight ? 0.52 : 0.34;
			const hoverAlpha = isLight ? 0.9 : 0.68;

			for (let row = 0; row < rowCount; row++) {
				const start = rowStart[row] ?? 0;
				const end = rowEnd[row] ?? 0;
				const rowCenterY = rowCy[row] ?? 0;

				let rowCircleDy = 0;
				let rowCouldHitCircle = false;
				if (applyDynamicCircle) {
					const rowTopY = rowCenterY - halfTile;
					const closestY = Math.max(
						rowTopY,
						Math.min(animCircleCenterY, rowTopY + tileSize),
					);
					rowCircleDy = closestY - animCircleCenterY;
					rowCouldHitCircle = Math.abs(rowCircleDy) < animCircleCutoutR;
				}

				const ny = (rowNoiseY[row] ?? 0) - tNoiseY;
				const iy = Math.floor(ny);
				const fy = ny - iy;
				const uy = fy * fy * (3 - 2 * fy);

				let rowCanHover = false;
				let rowHoverMaxDxSq = 0;
				let rowHoverDdySq = 0;
				if (checkHover) {
					const ddy = rowCenterY - ptrY;
					if (ddy > -HOVER_CUTOFF && ddy < HOVER_CUTOFF) {
						rowCanHover = true;
						rowHoverDdySq = ddy * ddy;
						rowHoverMaxDxSq = HOVER_CUTOFF_SQ - rowHoverDdySq;
					}
				}

				let activeRowRipples = 0;
				if (activeRipples > 0) {
					for (let rIdx = 0; rIdx < activeRipples; rIdx++) {
						const rp = preparedRipples[rIdx];
						if (!rp) continue;
						const dy = rowCenterY - rp.y;
						if (dy > -rp.maxRadius && dy < rp.maxRadius) {
							rowRippleIdx[activeRowRipples] = rIdx;
							rowRippleDySq[activeRowRipples] = dy * dy;
							activeRowRipples++;
						}
					}
				}

				for (let i = start; i < end; i++) {
					const tileCx = cxArr[i] ?? 0;
					if (rowCouldHitCircle) {
						const tileX = tileCx - halfTile;
						const closestX = Math.max(
							tileX,
							Math.min(centerX, tileX + tileSize),
						);
						if (
							Math.hypot(closestX - centerX, rowCircleDy) < animCircleCutoutR
						) {
							continue;
						}
					}
					const wave = sampleSmoothNoiseRow(
						(noiseXArr[i] ?? 0) + tNoiseX,
						iy,
						uy,
						noiseCache,
					);

					const lutIdx =
						((t * (scaledSpeed[i] ?? 0) + (scaledPhase[i] ?? 0)) >>> 0) &
						SHIMMER_LUT_MASK;
					const shimmer = SHIMMER_LUT[lutIdx] ?? 0;

					let intensity = 0.15 + 0.25 * wave + 0.6 * shimmer;
					if (intensity > 1) intensity = 1;
					else if (intensity < 0) intensity = 0;

					let hoverVal = 0;
					if (!canSkipHoverLoop) {
						const prevHover = hoverVals[i] ?? 0;
						let targetHover = 0;
						if (rowCanHover) {
							const ddx = tileCx - ptrX;
							const ddxSq = ddx * ddx;
							if (ddxSq < rowHoverMaxDxSq) {
								targetHover = fastNegExp(
									(ddxSq + rowHoverDdySq) / HOVER_RADIUS_SQ2,
								);
							}
						}
						if (targetHover !== 0 || prevHover !== 0) {
							hoverVal = prevHover + (targetHover - prevHover) * 0.055;
							if (hoverVal > 0.002) {
								hoverVals[i] = hoverVal;
								nextHasActiveHover = true;
							} else {
								hoverVals[i] = 0;
							}
						}
					}

					let rippleGlow = 0;
					if (activeRowRipples > 0) {
						for (let rj = 0; rj < activeRowRipples; rj++) {
							const rp = preparedRipples[rowRippleIdx[rj] ?? 0];
							if (!rp) continue;
							const dx = tileCx - rp.x;
							const distSq = dx * dx + (rowRippleDySq[rj] ?? 0);
							if (distSq < rp.minRadiusSq || distSq > rp.maxRadiusSq) continue;

							const ringDiff = Math.sqrt(distSq) - rp.waveRadius;
							const ringBand = fastNegExp(
								(ringDiff * ringDiff) / RIPPLE_RING_SIGMA_SQ2,
							);
							const shimmerMod =
								0.68 + 0.32 * Math.sin(rp.age * 11 + (hArr[i] ?? 0) * 18);
							const val = ringBand * rp.fadeOut * shimmerMod;
							if (val > rippleGlow) {
								rippleGlow = val;
							}
						}
					}

					const activeBoost = Math.min(1, Math.max(hoverVal, rippleGlow));
					const palIdx = palIdxArr[i] ?? 0;

					const fillStyle =
						activeBoost <= 0
							? (restThemeLut[palIdx as 0 | 1 | 2]?.[
									SHIMMER_REST_STEP_LUT[lutIdx] ?? 0
								] ?? "rgb(217,249,157)")
							: resolveBoostedTileFillStyle(
									currentTheme,
									palIdx,
									shimmer,
									rippleGlow,
									activeBoost,
									rgbCache,
								);

					if (fillStyle !== lastFillStyle) {
						ctx.fillStyle = fillStyle;
						lastFillStyle = fillStyle;
					}

					const baseAlpha = alphaOffset + intensity * alphaSpan;
					ctx.globalAlpha =
						activeBoost <= 0
							? baseAlpha
							: lerp(baseAlpha, hoverAlpha, activeBoost);

					ctx.setTransform(dpr, 0, 0, dpr, xDpr[i] ?? 0, yDpr[i] ?? 0);
					ctx.fill(tilePath);
				}
			}

			hasActiveHover = nextHasActiveHover;
			ctx.globalAlpha = 1;
			if (shouldSnapSettledCircle) {
				rebuildLayout(false, true);
			}
		};

		const scheduleFrame = () => {
			if (destroyed || raf !== 0) return;
			if (!visible || document.hidden) return;
			if (reducedRef.current && !dirty) return;
			raf = requestAnimationFrame(renderFrame);
		};

		const renderFrame = (now: number) => {
			raf = 0;
			if (destroyed || !visible || document.hidden) return;
			const isReduced = reducedRef.current;
			if (isReduced && !dirty) return;
			dirty = false;

			drawFrame(now);

			if (!isReduced && visible && !document.hidden) {
				raf = requestAnimationFrame(renderFrame);
			}
		};

		triggerRenderRef.current = () => {
			dirty = true;
			scheduleFrame();
		};

		const measureHollows = (rootRect: DOMRect): MosaicHollowRect[] => {
			const next: MosaicHollowRect[] = [];
			const propHollows = hollowsPropRef.current;
			if (propHollows && propHollows.length > 0) {
				for (const h of propHollows) {
					next.push({
						x: Math.round(h.x),
						y: Math.round(h.y),
						width: Math.round(h.width),
						height: Math.round(h.height),
						radiusPx: h.radiusPx ?? 0,
						paddingPx: h.paddingPx ?? 0,
					});
				}
			}

			const els = root.querySelectorAll<HTMLElement>("[data-mosaic-hollow]");
			for (const el of els) {
				const er = el.getBoundingClientRect();
				if (er.width <= 0 || er.height <= 0) continue;
				const padAttr = el.dataset.mosaicHollowPadding;
				const radAttr = el.dataset.mosaicHollowRadius;
				const parsedPad = padAttr !== undefined ? Number(padAttr) : 0;
				const parsedRad = radAttr !== undefined ? Number(radAttr) : 14;
				next.push({
					x: Math.round(er.left - rootRect.left),
					y: Math.round(er.top - rootRect.top),
					width: Math.round(er.width),
					height: Math.round(er.height),
					paddingPx: Number.isFinite(parsedPad) ? parsedPad : 0,
					radiusPx: Number.isFinite(parsedRad) ? parsedRad : 14,
				});
			}
			return next;
		};

		const rebuildLayout = (
			forceCanvasResize = false,
			forceGeometryRebuild = false,
		) => {
			const rect = root.getBoundingClientRect();
			rectLeft = rect.left;
			rectTop = rect.top;
			rectDirty = false;

			const nextDpr = Math.min(window.devicePixelRatio || 1, 2);
			const nextWidth = Math.max(1, Math.round(rect.width));
			const nextHeightPx = Math.max(1, Math.round(rect.height));
			const nextHollows = measureHollows(rect);

			const sizeChanged =
				forceCanvasResize ||
				nextDpr !== dpr ||
				nextWidth !== width ||
				nextHeightPx !== heightPx;
			const hollowsChanged = !areHollowsEqual(activeHollows, nextHollows);

			if (
				!sizeChanged &&
				!hollowsChanged &&
				!forceGeometryRebuild &&
				geometry !== null
			) {
				return;
			}

			dpr = nextDpr;
			width = nextWidth;
			heightPx = nextHeightPx;
			activeHollows = nextHollows;

			if (sizeChanged) {
				canvas.width = Math.round(width * dpr);
				canvas.height = Math.round(heightPx * dpr);
			}

			const currentCircle = circleTargetRef.current;
			const useBaseGridForAnim =
				isCircleAnimating && currentCircle !== null && !reducedRef.current;

			const nextGeometry = getCachedMosaicGridGeometry({
				width,
				heightPx,
				dpr,
				tileSize,
				tileGap,
				topOffset,
				curveDropPx,
				slotShape: useBaseGridForAnim ? "rect" : slotShape,
				slotCols: useBaseGridForAnim ? 0 : slotCols,
				slotRows: useBaseGridForAnim ? 0 : slotRows,
				slotStartRow: useBaseGridForAnim ? 0 : slotStartRowProp,
				circleTopPx: useBaseGridForAnim ? undefined : currentCircle?.topPx,
				circleDiameterPx: useBaseGridForAnim
					? undefined
					: currentCircle?.diameterPx,
				circlePaddingPx: currentCircle?.paddingPx ?? 6,
				hollows: activeHollows,
			});

			const transferred = transferHoverValues(
				geometry,
				hoverVals,
				hasActiveHover,
				nextGeometry,
			);
			geometry = nextGeometry;
			hoverVals = transferred.hoverVals;
			hasActiveHover = transferred.hasActiveHover;

			dirty = true;
			// Synchronously paint newly sized/cutout bitmap to avoid 1-frame blank flicker.
			if (visible && !document.hidden) {
				dirty = false;
				drawFrame(performance.now());
			}
			scheduleFrame();
		};

		rebuildHollowsRef.current = () => rebuildLayout(false, false);

		onCircleTargetChangeRef.current = () => {
			const nextTarget = circleTargetRef.current;
			if (!nextTarget) {
				isCircleAnimating = false;
				rebuildLayout(false, true);
				return;
			}
			const targetCenterY = nextTarget.topPx + nextTarget.diameterPx / 2;
			const targetCutoutR = nextTarget.diameterPx / 2 + nextTarget.paddingPx;
			if (reducedRef.current) {
				animCircleCenterY = targetCenterY;
				animCircleCutoutR = targetCutoutR;
				isCircleAnimating = false;
				rebuildLayout(false, true);
				return;
			}
			if (
				Math.abs(targetCenterY - animCircleCenterY) > 0.35 ||
				Math.abs(targetCutoutR - animCircleCutoutR) > 0.35
			) {
				isCircleAnimating = true;
				lastAnimNow = performance.now();
				rebuildLayout(false, true);
			}
		};

		emitRippleImplRef.current = (xPx?: number, yPx?: number) => {
			if (reducedRef.current) return;
			const rx = xPx ?? width / 2;
			const ry =
				yPx ?? (circleTargetRef.current ? animCircleCenterY : heightPx / 2);
			ripplesRef.current.push({
				x: rx,
				y: ry,
				startSec: (performance.now() - startTime) / 1000,
			});
			if (ripplesRef.current.length > 6) {
				ripplesRef.current.shift();
			}
			scheduleFrame();
		};

		const observedHollowEls = new Set<HTMLElement>();
		const ro = new ResizeObserver(() => rebuildLayout(false));
		ro.observe(root);

		const syncHollowObservers = () => {
			const currentEls = new Set(
				root.querySelectorAll<HTMLElement>("[data-mosaic-hollow]"),
			);
			for (const el of observedHollowEls) {
				if (!currentEls.has(el)) {
					ro.unobserve(el);
					observedHollowEls.delete(el);
				}
			}
			for (const el of currentEls) {
				if (!observedHollowEls.has(el)) {
					ro.observe(el);
					observedHollowEls.add(el);
				}
			}
		};

		syncHollowObservers();
		rebuildLayout(true);

		const mo = new MutationObserver(() => {
			syncHollowObservers();
			rebuildLayout(false);
		});
		mo.observe(root, {
			childList: true,
			subtree: true,
			attributes: true,
			attributeFilter: [
				"data-mosaic-hollow",
				"data-mosaic-hollow-padding",
				"data-mosaic-hollow-radius",
			],
		});

		const io = new IntersectionObserver(([entry]) => {
			const nextVisible = entry?.isIntersecting ?? true;
			if (nextVisible === visible) return;
			visible = nextVisible;
			if (visible) {
				dirty = true;
				scheduleFrame();
			} else if (raf !== 0) {
				cancelAnimationFrame(raf);
				raf = 0;
			}
		});
		io.observe(root);

		const onVisibilityChange = () => {
			if (document.hidden) {
				if (raf !== 0) {
					cancelAnimationFrame(raf);
					raf = 0;
				}
			} else {
				dirty = true;
				scheduleFrame();
			}
		};
		document.addEventListener("visibilitychange", onVisibilityChange);

		const invalidateRect = () => {
			rectDirty = true;
		};
		window.addEventListener("scroll", invalidateRect, {
			capture: true,
			passive: true,
		});

		const onPointerMove = (ev: PointerEvent) => {
			if (reducedRef.current) return;
			ensureRect();
			pointerRef.current.x = ev.clientX - rectLeft;
			pointerRef.current.y = ev.clientY - rectTop;
			pointerRef.current.active = true;
		};
		const onPointerLeave = () => {
			pointerRef.current.active = false;
		};
		const onPointerDown = (ev: PointerEvent) => {
			if (reducedRef.current) return;
			const target = ev.target as Element | null;
			if (target?.closest("button, a, [role='button']")) return;
			ensureRect();
			ripplesRef.current.push({
				x: ev.clientX - rectLeft,
				y: ev.clientY - rectTop,
				startSec: (performance.now() - startTime) / 1000,
			});
			if (ripplesRef.current.length > 6) {
				ripplesRef.current.shift();
			}
		};

		if (interactive) {
			root.addEventListener("pointermove", onPointerMove);
			root.addEventListener("pointerleave", onPointerLeave);
			root.addEventListener("pointerdown", onPointerDown);
		}

		scheduleFrame();

		return () => {
			destroyed = true;
			triggerRenderRef.current = null;
			rebuildHollowsRef.current = null;
			onCircleTargetChangeRef.current = null;
			emitRippleImplRef.current = null;
			if (raf !== 0) cancelAnimationFrame(raf);
			mo.disconnect();
			ro.disconnect();
			observedHollowEls.clear();
			io.disconnect();
			document.removeEventListener("visibilitychange", onVisibilityChange);
			window.removeEventListener("scroll", invalidateRect, { capture: true });
			root.removeEventListener("pointermove", onPointerMove);
			root.removeEventListener("pointerleave", onPointerLeave);
			root.removeEventListener("pointerdown", onPointerDown);
			ripplesRef.current = [];
			rgbCache.clear();
			canvas.remove();
		};
	}, [
		interactive,
		tileSize,
		tileGap,
		tileRadius,
		topOffset,
		curveDropPx,
		slotShape,
		slotCols,
		slotRows,
		slotStartRowProp,
	]);

	return (
		<div
			ref={rootRef}
			className={`msb-root relative isolate w-full min-h-[320px] overflow-hidden bg-transparent${className ? ` ${className}` : ""}`}
			style={{ height }}
		>
			{children != null && (
				<div className="msb-content relative z-[1]">{children}</div>
			)}
		</div>
	);
});

export default React.memo(MosaicShaderBackgroundImpl);
