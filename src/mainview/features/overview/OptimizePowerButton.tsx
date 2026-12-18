/**
 * @file OptimizePowerButton.tsx
 * @description Circular animated One-Tap Optimize hero button with idle, scanning, optimizing, and completing phases.
 * @architecture Presentational control in `src/mainview/features/overview/` driven by `one-tap-machine.ts` state from `OverviewPanel`.
 * @agent_note Respects `useReducedMotionPreference` and fires `onChargePulse` at the end of each scanning sweep.
 */
import { Search } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useId, useState } from "react";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
	useReducedMotionPreference,
} from "../../shared-ui/primitives";

type OptimizeButtonPhase = "idle" | "scanning" | "optimizing" | "completing";

export interface OptimizePowerButtonProps {
	diameterPx?: number;
	phase?: OptimizeButtonPhase;
	smartScanning?: boolean;
	progressPct?: number;
	onClick: () => void;
	onChargePulse?: () => void;
	onContextMenu?: (e: React.MouseEvent<HTMLButtonElement>) => void;
}

/** Exact Lucide `zap` path (`24x24` viewBox) for crisp outline + masked fill states. */
const ZAP_PATH =
	"M15.914 4a1.5 1.5 0 0 0-2.474-1.561l-9 9A1.5 1.5 0 0 0 5.5 14h4.002a.5.5 0 0 1 .471.666L8.086 20a1.5 1.5 0 0 0 2.475 1.56l9-9A1.5 1.5 0 0 0 18.5 10h-3.997a.5.5 0 0 1-.472-.667z";

/** Smoothly proportioned checkmark path (`24x24` viewBox) for completion tick animation. */
const CHECK_PATH = "M5.2 12.6 L9.8 17.2 L18.8 7.4";

const OUTER_RING_EDGE = 48;
const IDLE_STROKE = 5.5;
const HOVER_STROKE = 9.5;
const ACTIVE_STROKE = 11;

const ACTIVE_RADIUS = OUTER_RING_EDGE - ACTIVE_STROKE / 2; // 42.5
const ACTIVE_CIRCUMFERENCE = 2 * Math.PI * ACTIVE_RADIUS; // ~267.035
const ACTIVE_QUARTER = ACTIVE_CIRCUMFERENCE / 4; // ~66.759
const SCAN_GAP = 21;
const SCAN_SEGMENT = ACTIVE_QUARTER - SCAN_GAP;

const CHARGE_CYCLE_SEC = 1.5;

/**
 * Minimalist circular One-Tap Optimize button:
 * - Idle: clean circle with a thick solid ring and outlined thunderbolt.
 * - Hover: ring grows inward while the thunderbolt fills solid.
 * - Scanning: expands, thick ring splits into 4 rotating arc segments,
 *   and the thunderbolt plays a bottom-to-top masked charging sweep.
 * - Optimizing: 4-arc scanner settles into a muted full circular track
 *   with a determinate clockwise progress arc starting at 12 o'clock (0-100%).
 * - Completing: progress ring reaches 100% and an animated tick replaces the bolt.
 */
export function OptimizePowerButton({
	diameterPx = 86,
	phase = "idle",
	smartScanning = false,
	progressPct = 0,
	onClick,
	onChargePulse,
	onContextMenu,
}: OptimizePowerButtonProps) {
	const reduced = useReducedMotionPreference();
	const [hovered, setHovered] = useState(false);
	const rawId = useId().replace(/:/g, "");
	const maskId = `prune-zap-mask-${rawId}`;
	const gradId = `prune-zap-grad-${rawId}`;
	const baseGlowId = `prune-ring-glow-${rawId}`;
	const progressGlowId = `prune-progress-glow-${rawId}`;

	const isScanning = phase === "scanning";
	const isOptimizing = phase === "optimizing";
	const isCompleting = phase === "completing";
	const isSmartScanning = phase === "idle" && smartScanning;
	const isBusy = isScanning || isOptimizing || isCompleting || isSmartScanning;

	const clampedPct = Math.max(0, Math.min(100, progressPct));
	const progressFraction = isCompleting ? 1 : clampedPct / 100;

	// Emit synchronized mosaic pulse right as the bottom-to-top charge sweep peaks during scanning.
	useEffect(() => {
		if (!isScanning || reduced || !onChargePulse) return;
		const peakOffsetMs = Math.round(CHARGE_CYCLE_SEC * 0.45 * 1000);
		const intervalMs = Math.round(CHARGE_CYCLE_SEC * 1000);
		let intervalId: number | null = null;
		const timeoutId = window.setTimeout(() => {
			onChargePulse();
			intervalId = window.setInterval(onChargePulse, intervalMs);
		}, peakOffsetMs);
		return () => {
			window.clearTimeout(timeoutId);
			if (intervalId !== null) window.clearInterval(intervalId);
		};
	}, [isScanning, reduced, onChargePulse]);

	const ringStrokeWidth = isBusy
		? ACTIVE_STROKE
		: hovered
			? HOVER_STROKE
			: IDLE_STROKE;
	const ringRadius = OUTER_RING_EDGE - ringStrokeWidth / 2;

	const baseRingDasharray = isScanning
		? `${SCAN_SEGMENT.toFixed(2)} ${SCAN_GAP}`
		: undefined;

	const baseRingOpacity =
		isOptimizing || isSmartScanning
			? 0.18
			: isCompleting
				? 0.22
				: hovered || isScanning
					? 0.98
					: 0.78;

	const showDeterminateArc = isOptimizing || isCompleting || isSmartScanning;
	const determinateOpacity = isCompleting || clampedPct > 0 ? 0.98 : 0;

	const tooltipLabel = isSmartScanning
		? `Smart System Scan (${Math.round(clampedPct)}%)`
		: isScanning
			? "Scanning & diagnosing system..."
			: isOptimizing
				? `Optimizing system (${Math.round(clampedPct)}%)`
				: isCompleting
					? "Optimization complete (click to view dashboard)"
					: "One-tap System Optimization";

	return (
		<motion.div
			initial={false}
			animate={{ width: diameterPx, height: diameterPx }}
			transition={
				reduced
					? { duration: 0.08 }
					: { type: "spring", stiffness: 250, damping: 25 }
			}
			className="relative inline-flex items-center justify-center"
		>
			<Tooltip>
				<TooltipTrigger asChild>
					<motion.button
						type="button"
						aria-label={tooltipLabel}
						aria-busy={isScanning || isOptimizing || isSmartScanning}
						onClick={onClick}
						onContextMenu={onContextMenu}
						onHoverStart={() => setHovered(true)}
						onHoverEnd={() => setHovered(false)}
						whileTap={
							reduced || isScanning || isOptimizing || isSmartScanning
								? undefined
								: { scale: 0.94 }
						}
						animate={
							reduced && isScanning
								? { opacity: [0.78, 1, 0.78] }
								: { opacity: 1 }
						}
						transition={
							reduced && isScanning
								? {
										duration: 1.6,
										repeat: Number.POSITIVE_INFINITY,
										ease: "easeInOut",
									}
								: { type: "spring", stiffness: 360, damping: 24 }
						}
						className="group relative flex h-full w-full cursor-pointer items-center justify-center rounded-full bg-transparent text-[var(--accent-prune)] focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--border-focus)]"
					>
						{/* Base Ring SVG (solid at idle/hover, 4 rotating arcs while scanning, muted track while optimizing/smart-scanning) */}
						<motion.svg
							viewBox="0 0 100 100"
							aria-hidden="true"
							animate={!reduced && isScanning ? { rotate: 360 } : { rotate: 0 }}
							transition={
								!reduced && isScanning
									? {
											duration: 1.8,
											repeat: Number.POSITIVE_INFINITY,
											ease: "linear",
										}
									: { duration: 0.2, ease: [0.2, 0.8, 0.2, 1] }
							}
							className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
						>
							<defs>
								<filter
									id={baseGlowId}
									x="-30%"
									y="-30%"
									width="160%"
									height="160%"
								>
									<feGaussianBlur stdDeviation="2.6" />
								</filter>
							</defs>

							{/* Ambient halo for idle/hover/scanning */}
							<motion.circle
								cx="50"
								cy="50"
								fill="none"
								stroke="var(--accent-prune)"
								strokeLinecap="round"
								strokeDasharray={baseRingDasharray}
								filter={`url(#${baseGlowId})`}
								initial={false}
								animate={{
									r: ringRadius,
									strokeWidth: ringStrokeWidth + 4,
									strokeOpacity:
										isOptimizing || isSmartScanning
											? 0.08
											: hovered || isBusy
												? 0.34
												: 0.16,
								}}
								transition={
									reduced
										? { duration: 0.08 }
										: { type: "spring", stiffness: 320, damping: 26 }
								}
							/>

							{/* Primary ring */}
							<motion.circle
								cx="50"
								cy="50"
								fill="none"
								stroke="var(--accent-prune)"
								strokeLinecap="round"
								strokeDasharray={baseRingDasharray}
								initial={false}
								animate={{
									r: ringRadius,
									strokeWidth: ringStrokeWidth,
									strokeOpacity: baseRingOpacity,
								}}
								transition={
									reduced
										? { duration: 0.08 }
										: { type: "spring", stiffness: 320, damping: 26 }
								}
							/>
						</motion.svg>

						{/* Determinate Clockwise Progress Ring Overlay (unitless pathLength locked to 12 o'clock) */}
						{showDeterminateArc && (
							<svg
								viewBox="0 0 100 100"
								aria-hidden="true"
								className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
							>
								<defs>
									<filter
										id={progressGlowId}
										x="-30%"
										y="-30%"
										width="160%"
										height="160%"
									>
										<feGaussianBlur stdDeviation="2.6" />
									</filter>
								</defs>
								<g transform="rotate(-90 50 50)">
									<motion.circle
										cx="50"
										cy="50"
										r={ACTIVE_RADIUS}
										fill="none"
										stroke="var(--accent-prune)"
										strokeWidth={ACTIVE_STROKE + 4}
										strokeLinecap="round"
										filter={`url(#${progressGlowId})`}
										initial={{
											pathLength: 0,
											strokeOpacity: 0,
										}}
										animate={{
											pathLength: progressFraction,
											strokeOpacity: isCompleting
												? 0.42
												: clampedPct > 0
													? 0.3
													: 0,
										}}
										transition={
											reduced
												? { duration: 0.08 }
												: { duration: 0.42, ease: [0.2, 0.8, 0.2, 1] }
										}
									/>
									<motion.circle
										cx="50"
										cy="50"
										r={ACTIVE_RADIUS}
										fill="none"
										stroke="var(--accent-prune)"
										strokeWidth={ACTIVE_STROKE}
										strokeLinecap="round"
										initial={{
											pathLength: 0,
											strokeOpacity: 0,
										}}
										animate={{
											pathLength: progressFraction,
											strokeOpacity: determinateOpacity,
										}}
										transition={
											reduced
												? { duration: 0.08 }
												: { duration: 0.42, ease: [0.2, 0.8, 0.2, 1] }
										}
									/>
								</g>
							</svg>
						)}

						{/* Centered Icon: Search (smart-scanning), Thunderbolt (idle/scanning/optimizing), or Checkmark (completing) */}
						<div className="pointer-events-none relative z-10 flex h-[40%] w-[40%] items-center justify-center">
							<AnimatePresence mode="wait" initial={false}>
								{isCompleting ? (
									<motion.svg
										key="tick"
										viewBox="0 0 24 24"
										aria-hidden="true"
										initial={{ opacity: 0, scale: 0.72 }}
										animate={{ opacity: 1, scale: 1 }}
										exit={{ opacity: 0, scale: 0.8 }}
										transition={{
											duration: reduced ? 0.08 : 0.2,
											ease: [0.2, 0.8, 0.2, 1],
										}}
										className="h-full w-full text-current"
									>
										<motion.path
											d={CHECK_PATH}
											fill="none"
											stroke="currentColor"
											strokeWidth="2.4"
											strokeLinecap="round"
											strokeLinejoin="round"
											initial={{ pathLength: reduced ? 1 : 0 }}
											animate={{ pathLength: 1 }}
											transition={{
												duration: reduced ? 0.05 : 0.36,
												delay: reduced ? 0 : 0.05,
												ease: [0.2, 0.8, 0.2, 1],
											}}
										/>
									</motion.svg>
								) : isSmartScanning ? (
									<motion.div
										key="search"
										initial={{ opacity: 0, scale: 0.78 }}
										animate={{ opacity: 1, scale: 1 }}
										exit={{ opacity: 0, scale: 0.72 }}
										transition={{
											duration: reduced ? 0.08 : 0.18,
											ease: [0.2, 0.8, 0.2, 1],
										}}
										className="flex h-full w-full items-center justify-center text-current"
									>
										<Search
											className="h-full w-full stroke-[1.9]"
											aria-hidden="true"
										/>
									</motion.div>
								) : (
									<motion.svg
										key="bolt"
										viewBox="0 0 24 24"
										aria-hidden="true"
										initial={{ opacity: 0, scale: 0.85 }}
										animate={{ opacity: 1, scale: 1 }}
										exit={{ opacity: 0, scale: 0.68 }}
										transition={{
											duration: reduced ? 0.08 : 0.18,
											ease: [0.2, 0.8, 0.2, 1],
										}}
										className="h-full w-full"
									>
										<defs>
											<linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
												<stop
													offset="0%"
													stopColor="white"
													stopOpacity="0.15"
												/>
												<stop offset="18%" stopColor="white" stopOpacity="1" />
												<stop offset="82%" stopColor="white" stopOpacity="1" />
												<stop
													offset="100%"
													stopColor="white"
													stopOpacity="0.15"
												/>
											</linearGradient>
											<mask id={maskId}>
												<rect width="24" height="24" fill="black" />
												{isScanning && !reduced ? (
													<motion.rect
														x="0"
														width="24"
														height="24"
														fill={`url(#${gradId})`}
														initial={{ y: 24 }}
														animate={{ y: [24, 0, 0, -24] }}
														transition={{
															duration: CHARGE_CYCLE_SEC,
															times: [0, 0.42, 0.56, 1],
															repeat: Number.POSITIVE_INFINITY,
															ease: "easeInOut",
														}}
													/>
												) : (
													<rect width="24" height="24" fill="white" />
												)}
											</mask>
										</defs>

										{/* Base outline */}
										<motion.path
											d={ZAP_PATH}
											fill="none"
											stroke="currentColor"
											strokeWidth="1.75"
											strokeLinecap="round"
											strokeLinejoin="round"
											animate={{
												strokeOpacity: isScanning ? 0.36 : 1,
											}}
											transition={{ duration: 0.18 }}
										/>

										{/* Filled bolt layer */}
										<motion.path
											d={ZAP_PATH}
											fill="currentColor"
											stroke="currentColor"
											strokeWidth="1.25"
											strokeLinecap="round"
											strokeLinejoin="round"
											mask={`url(#${maskId})`}
											initial={false}
											animate={{
												fillOpacity: isBusy || hovered ? 1 : 0,
												strokeOpacity: isBusy || hovered ? 1 : 0,
											}}
											transition={{
												duration: 0.2,
												ease: [0.2, 0.8, 0.2, 1],
											}}
										/>
									</motion.svg>
								)}
							</AnimatePresence>
						</div>
					</motion.button>
				</TooltipTrigger>
				<TooltipContent side="bottom">{tooltipLabel}</TooltipContent>
			</Tooltip>
		</motion.div>
	);
}
