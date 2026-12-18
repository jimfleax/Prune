/**
 * @file BootScreen.tsx
 * @description Animated startup splash screen that forms the Prune logo mark while waiting for system capabilities to load.
 * @architecture Renders a frameless/framed window shell with `TitleBar` and coordinates timed motion phases before invoking `onBootComplete`.
 * @agent_note Respects `useReducedMotionPreference`; `canCompleteBoot` requires both `holdElapsed` and non-null `capabilities`.
 */

import { Cog } from "lucide-react";
import { AnimatePresence, motion } from "motion/react";
import { useEffect, useRef, useState } from "react";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { cn } from "./format";
import { useReducedMotionPreference } from "./primitives";
import { TitleBar } from "./TitleBar";

export type BootAnimationPhase = "lined-up" | "rearranging" | "formed";

const BOOT_TILE_SIZE_PX = 32;
const BOOT_TILE_GAP_PX = 6;
export const BOOT_TILE_PITCH_PX = BOOT_TILE_SIZE_PX + BOOT_TILE_GAP_PX;

const BOOT_INITIAL_HOLD_MS = 450;
const BOOT_REARRANGE_DURATION_SEC = 1.05;
const BOOT_STAGGER_SEC = 0.06;
export const BOOT_POST_FORM_HOLD_MS = 1300;
const BOOT_REDUCED_HOLD_MS = 400;

export const BOOT_LINED_UP_POSITIONS = {
	topLeft: { x: -1.5 * BOOT_TILE_PITCH_PX, y: 0 },
	bottomLeft: { x: -0.5 * BOOT_TILE_PITCH_PX, y: 0 },
	topRight: { x: 0.5 * BOOT_TILE_PITCH_PX, y: 0 },
	gear: { x: 1.5 * BOOT_TILE_PITCH_PX, y: 0 },
} as const;

export const BOOT_FORMED_POSITIONS = {
	topLeft: { x: -0.5 * BOOT_TILE_PITCH_PX, y: -0.5 * BOOT_TILE_PITCH_PX },
	bottomLeft: { x: -0.5 * BOOT_TILE_PITCH_PX, y: 0.5 * BOOT_TILE_PITCH_PX },
	topRight: { x: 0.5 * BOOT_TILE_PITCH_PX, y: -0.5 * BOOT_TILE_PITCH_PX },
	gear: { x: 0.5 * BOOT_TILE_PITCH_PX, y: 0.5 * BOOT_TILE_PITCH_PX },
} as const;

const BOOT_EASE = [0.22, 1, 0.36, 1] as const;

/**
 * Determines whether the boot sequence has finished both its post-form hold and capability check.
 * @param holdElapsed - Whether the post-formation hold timer has completed.
 * @param capabilitiesLoaded - Whether `SystemCapabilities` has been received from the backend.
 * @returns `true` when the boot screen may transition to the main application.
 */
export function canCompleteBoot(
	holdElapsed: boolean,
	capabilitiesLoaded: boolean,
): boolean {
	return holdElapsed && capabilitiesLoaded;
}

/** Props for the {@link BootScreen} component. */
export interface BootScreenProps {
	capabilities: SystemCapabilities | null;
	isMaximized: boolean;
	onMaximizedChange: (maximized: boolean) => void;
	onBootComplete: () => void;
	onOpenAbout?: () => void;
}

/**
 * Displays the animated Prune boot sequence and transitions once capabilities are ready.
 * @component
 * @param props - Capabilities state, window maximization handlers, and boot-completion callback.
 * @returns The rendered boot screen.
 */
export function BootScreen({
	capabilities,
	isMaximized,
	onMaximizedChange,
	onBootComplete,
	onOpenAbout,
}: BootScreenProps) {
	const reduced = useReducedMotionPreference();
	const [phase, setPhase] = useState<BootAnimationPhase>(() =>
		reduced ? "formed" : "lined-up",
	);
	const [holdElapsed, setHoldElapsed] = useState(false);
	const completedRef = useRef(false);
	const onBootCompleteRef = useRef(onBootComplete);
	onBootCompleteRef.current = onBootComplete;

	// Reduced-motion mode jumps straight to the formed mark.
	useEffect(() => {
		if (reduced) {
			setPhase("formed");
		}
	}, [reduced]);

	// Step 1 -> Step 2: hold the lined-up row briefly, then begin rearrangement.
	useEffect(() => {
		if (reduced || phase !== "lined-up") return;
		const timer = window.setTimeout(() => {
			setPhase("rearranging");
		}, BOOT_INITIAL_HOLD_MS);
		return () => window.clearTimeout(timer);
	}, [phase, reduced]);

	// Fallback guard so phase transitions to "formed" even if motion callbacks are skipped.
	useEffect(() => {
		if (reduced || phase !== "rearranging") return;
		const maxMotionMs = Math.round(
			(BOOT_REARRANGE_DURATION_SEC + BOOT_STAGGER_SEC * 3 + 0.1) * 1000,
		);
		const timer = window.setTimeout(() => {
			setPhase("formed");
		}, maxMotionMs);
		return () => window.clearTimeout(timer);
	}, [phase, reduced]);

	// Step 3: Wait exactly 1.3s after the P + gear mark is formed before unlocking.
	useEffect(() => {
		if (phase !== "formed") return;
		const holdMs = reduced ? BOOT_REDUCED_HOLD_MS : BOOT_POST_FORM_HOLD_MS;
		const timer = window.setTimeout(() => {
			setHoldElapsed(true);
		}, holdMs);
		return () => window.clearTimeout(timer);
	}, [phase, reduced]);

	// Step 4: Navigate to the appropriate page once both the 1.3s hold and capabilities check complete.
	useEffect(() => {
		if (!canCompleteBoot(holdElapsed, capabilities !== null)) return;
		if (completedRef.current) return;
		completedRef.current = true;
		onBootCompleteRef.current();
	}, [holdElapsed, capabilities]);

	const positions =
		phase === "lined-up" ? BOOT_LINED_UP_POSITIONS : BOOT_FORMED_POSITIONS;

	const isRearranging = phase === "rearranging";
	const isFormed = phase === "formed";

	return (
		<div
			className={cn(
				"h-screen w-screen overflow-hidden bg-transparent",
				isMaximized ? "p-0" : "p-4",
			)}
		>
			<div
				className={cn(
					"flex h-full w-full min-h-0 min-w-0 flex-col overflow-hidden bg-[var(--surface-canvas)] text-[var(--ink-primary)]",
					isMaximized
						? "rounded-none border-0"
						: "rounded-[var(--radius-sheet)] border border-[var(--border-default)] [box-shadow:var(--shadow-window)]",
				)}
			>
				<TitleBar
					capabilities={capabilities}
					isMaximized={isMaximized}
					onMaximizedChange={onMaximizedChange}
					inspectorOpen={false}
					onToggleInspector={() => {}}
					onOpenAbout={onOpenAbout}
				/>

				<main className="relative flex flex-1 flex-col items-center justify-center overflow-hidden p-8 select-none">
					{/* Soft ambient radial wash behind the logo mark */}
					<div
						aria-hidden="true"
						className="pointer-events-none absolute h-72 w-72 rounded-full opacity-20 blur-3xl"
						style={{
							background:
								"radial-gradient(circle, var(--accent-prune) 0%, transparent 70%)",
						}}
					/>

					{/* Animated 3-square + gear mark stage */}
					<div
						role="img"
						aria-label="Prune starting up"
						className="relative flex h-24 w-44 items-center justify-center"
					>
						{/* Top-left square of the P */}
						<motion.div
							initial={
								reduced
									? {
											x: BOOT_FORMED_POSITIONS.topLeft.x,
											y: BOOT_FORMED_POSITIONS.topLeft.y,
											opacity: 0,
										}
									: {
											x: BOOT_LINED_UP_POSITIONS.topLeft.x,
											y: BOOT_LINED_UP_POSITIONS.topLeft.y,
											opacity: 0,
											scale: 0.88,
										}
							}
							animate={{
								x: positions.topLeft.x,
								y: positions.topLeft.y,
								opacity: 1,
								scale: 1,
							}}
							transition={{
								duration: reduced
									? 0.15
									: isRearranging
										? BOOT_REARRANGE_DURATION_SEC
										: 0.3,
								delay: isRearranging && !reduced ? 0 : 0,
								ease: BOOT_EASE,
							}}
							style={{
								width: BOOT_TILE_SIZE_PX,
								height: BOOT_TILE_SIZE_PX,
								marginLeft: -BOOT_TILE_SIZE_PX / 2,
								marginTop: -BOOT_TILE_SIZE_PX / 2,
								backgroundColor: "var(--accent-prune)",
							}}
							className="absolute left-1/2 top-1/2 rounded-[8px] shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]"
						/>

						{/* Bottom-left square of the P (stacked vertically under top-left) */}
						<motion.div
							initial={
								reduced
									? {
											x: BOOT_FORMED_POSITIONS.bottomLeft.x,
											y: BOOT_FORMED_POSITIONS.bottomLeft.y,
											opacity: 0,
										}
									: {
											x: BOOT_LINED_UP_POSITIONS.bottomLeft.x,
											y: BOOT_LINED_UP_POSITIONS.bottomLeft.y,
											opacity: 0,
											scale: 0.88,
										}
							}
							animate={{
								x: positions.bottomLeft.x,
								y: positions.bottomLeft.y,
								opacity: 1,
								scale: 1,
							}}
							transition={{
								duration: reduced
									? 0.15
									: isRearranging
										? BOOT_REARRANGE_DURATION_SEC
										: 0.3,
								delay: isRearranging && !reduced ? BOOT_STAGGER_SEC : 0.04,
								ease: BOOT_EASE,
							}}
							style={{
								width: BOOT_TILE_SIZE_PX,
								height: BOOT_TILE_SIZE_PX,
								marginLeft: -BOOT_TILE_SIZE_PX / 2,
								marginTop: -BOOT_TILE_SIZE_PX / 2,
								backgroundColor: "var(--greeting-via)",
							}}
							className="absolute left-1/2 top-1/2 rounded-[8px] opacity-95 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]"
						/>

						{/* Top-right square of the P (to the right of top-left square) */}
						<motion.div
							initial={
								reduced
									? {
											x: BOOT_FORMED_POSITIONS.topRight.x,
											y: BOOT_FORMED_POSITIONS.topRight.y,
											opacity: 0,
										}
									: {
											x: BOOT_LINED_UP_POSITIONS.topRight.x,
											y: BOOT_LINED_UP_POSITIONS.topRight.y,
											opacity: 0,
											scale: 0.88,
										}
							}
							animate={{
								x: positions.topRight.x,
								y: positions.topRight.y,
								opacity: 1,
								scale: 1,
							}}
							transition={{
								duration: reduced
									? 0.15
									: isRearranging
										? BOOT_REARRANGE_DURATION_SEC
										: 0.3,
								delay: isRearranging && !reduced ? BOOT_STAGGER_SEC * 2 : 0.08,
								ease: BOOT_EASE,
							}}
							style={{
								width: BOOT_TILE_SIZE_PX,
								height: BOOT_TILE_SIZE_PX,
								marginLeft: -BOOT_TILE_SIZE_PX / 2,
								marginTop: -BOOT_TILE_SIZE_PX / 2,
								backgroundColor: "var(--greeting-from)",
							}}
							className="absolute left-1/2 top-1/2 rounded-[8px] opacity-90 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]"
						/>

						{/* Gear icon (same size as squares; placed to the right of bottom-left square) */}
						<motion.div
							initial={
								reduced
									? {
											x: BOOT_FORMED_POSITIONS.gear.x,
											y: BOOT_FORMED_POSITIONS.gear.y,
											opacity: 0,
											rotate: 0,
										}
									: {
											x: BOOT_LINED_UP_POSITIONS.gear.x,
											y: BOOT_LINED_UP_POSITIONS.gear.y,
											opacity: 0,
											scale: 0.88,
											rotate: 0,
										}
							}
							animate={{
								x: positions.gear.x,
								y: positions.gear.y,
								opacity: 1,
								scale: 1,
								rotate: reduced ? 0 : phase === "lined-up" ? 0 : 180,
							}}
							transition={{
								duration: reduced
									? 0.15
									: isRearranging
										? BOOT_REARRANGE_DURATION_SEC
										: 0.3,
								delay: isRearranging && !reduced ? BOOT_STAGGER_SEC * 3 : 0.12,
								ease: BOOT_EASE,
							}}
							onAnimationComplete={() => {
								if (phase === "rearranging") {
									setPhase("formed");
								}
							}}
							style={{
								width: BOOT_TILE_SIZE_PX,
								height: BOOT_TILE_SIZE_PX,
								marginLeft: -BOOT_TILE_SIZE_PX / 2,
								marginTop: -BOOT_TILE_SIZE_PX / 2,
							}}
							className="absolute left-1/2 top-1/2 flex items-center justify-center text-[var(--accent-prune)]"
						>
							<Cog className="h-8 w-8 stroke-[1.75]" />
						</motion.div>
					</div>

					{/* Brand wordmark revealed once the P + gear emblem forms */}
					<div className="mt-4 flex h-12 flex-col items-center justify-start">
						<AnimatePresence>
							{isFormed && (
								<motion.div
									key="boot-wordmark"
									initial={reduced ? { opacity: 0 } : { opacity: 0, y: 6 }}
									animate={{ opacity: 1, y: 0 }}
									exit={{ opacity: 0 }}
									transition={{
										duration: reduced ? 0.1 : 0.35,
										ease: BOOT_EASE,
									}}
									className="flex flex-col items-center gap-1"
								>
									<span className="font-display text-lg font-medium tracking-tight text-[var(--ink-primary)]">
										Prune
									</span>
									<span className="text-[11px] tracking-wide text-[var(--ink-muted)]">
										{holdElapsed && capabilities === null
											? "Checking system permissions..."
											: "Linux System Maintenance"}
									</span>
								</motion.div>
							)}
						</AnimatePresence>
					</div>
				</main>
			</div>
		</div>
	);
}
