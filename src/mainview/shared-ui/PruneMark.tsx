/**
 * @file PruneMark.tsx
 * @description Shared geometry constants, tile definitions, and formed 2x2 Prune emblem used across startup and permission screens.
 * @architecture Pure UI constants and stateless `PruneFormedMark` component in `src/mainview/shared-ui/` supporting `layoutId` handoff via `PRUNE_MARK_LAYOUT_ID`.
 * @agent_note Keep tile dimensions and positions synchronized with `BootScreen.test.ts` geometry expectations.
 */

import { Cog } from "lucide-react";

export const PRUNE_MARK_TILE_SIZE_PX = 32;
export const PRUNE_MARK_TILE_GAP_PX = 6;
export const PRUNE_MARK_TILE_PITCH_PX =
	PRUNE_MARK_TILE_SIZE_PX + PRUNE_MARK_TILE_GAP_PX;
export const PRUNE_MARK_SIZE_PX =
	PRUNE_MARK_TILE_SIZE_PX * 2 + PRUNE_MARK_TILE_GAP_PX;

export const PRUNE_MARK_LAYOUT_ID = "prune-boot-mark";
export const PRUNE_MARK_EASE = [0.22, 1, 0.36, 1] as const;

export const PRUNE_MARK_LINED_UP_POSITIONS = {
	topLeft: { x: -1.5 * PRUNE_MARK_TILE_PITCH_PX, y: 0 },
	bottomLeft: { x: -0.5 * PRUNE_MARK_TILE_PITCH_PX, y: 0 },
	topRight: { x: 0.5 * PRUNE_MARK_TILE_PITCH_PX, y: 0 },
	gear: { x: 1.5 * PRUNE_MARK_TILE_PITCH_PX, y: 0 },
} as const;

export const PRUNE_MARK_FORMED_POSITIONS = {
	topLeft: {
		x: -0.5 * PRUNE_MARK_TILE_PITCH_PX,
		y: -0.5 * PRUNE_MARK_TILE_PITCH_PX,
	},
	bottomLeft: {
		x: -0.5 * PRUNE_MARK_TILE_PITCH_PX,
		y: 0.5 * PRUNE_MARK_TILE_PITCH_PX,
	},
	topRight: {
		x: 0.5 * PRUNE_MARK_TILE_PITCH_PX,
		y: -0.5 * PRUNE_MARK_TILE_PITCH_PX,
	},
	gear: {
		x: 0.5 * PRUNE_MARK_TILE_PITCH_PX,
		y: 0.5 * PRUNE_MARK_TILE_PITCH_PX,
	},
} as const;

export interface PruneMarkSquareSpec {
	key: "topLeft" | "bottomLeft" | "topRight";
	backgroundColor: string;
	className: string;
	initialDelaySec: number;
	rearrangeStaggerIndex: number;
}

export const PRUNE_MARK_SQUARES: readonly PruneMarkSquareSpec[] = [
	{
		key: "topLeft",
		backgroundColor: "var(--accent-prune)",
		className: "rounded-[8px] shadow-[inset_0_1px_0_rgba(255,255,255,0.3)]",
		initialDelaySec: 0,
		rearrangeStaggerIndex: 0,
	},
	{
		key: "bottomLeft",
		backgroundColor: "var(--greeting-via)",
		className:
			"rounded-[8px] opacity-95 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]",
		initialDelaySec: 0.04,
		rearrangeStaggerIndex: 1,
	},
	{
		key: "topRight",
		backgroundColor: "var(--greeting-from)",
		className:
			"rounded-[8px] opacity-90 shadow-[inset_0_1px_0_rgba(255,255,255,0.25)]",
		initialDelaySec: 0.08,
		rearrangeStaggerIndex: 2,
	},
] as const;

/**
 * Computes the scaled pixel box size for {@link PruneFormedMark}.
 * @param scale - Proportional scale factor relative to the full `PRUNE_MARK_SIZE_PX` boot mark.
 * @returns Box width and height in pixels.
 */
export function getScaledPruneMarkSizePx(scale: number): number {
	return Math.round(PRUNE_MARK_SIZE_PX * scale);
}

/**
 * Renders the static formed 2x2 Prune emblem (three botanical squares plus gear) at a given scale.
 * @component
 * @param props - Optional uniform `scale` factor relative to the boot emblem size (`1`).
 * @returns The rendered formed emblem.
 */
export function PruneFormedMark({ scale = 1 }: { scale?: number }) {
	const tileSize = Math.round(PRUNE_MARK_TILE_SIZE_PX * scale);
	const scaledSize = getScaledPruneMarkSizePx(scale);
	const gap = Math.max(2, scaledSize - tileSize * 2);
	const pitch = tileSize + gap;
	const halfPitch = pitch / 2;
	const tileRadius = Math.max(4, Math.round(8 * scale));

	const tilePositions = {
		topLeft: { x: -halfPitch, y: -halfPitch },
		bottomLeft: { x: -halfPitch, y: halfPitch },
		topRight: { x: halfPitch, y: -halfPitch },
		gear: { x: halfPitch, y: halfPitch },
	} as const;

	return (
		<div
			className="relative shrink-0"
			style={{ width: scaledSize, height: scaledSize }}
		>
			{PRUNE_MARK_SQUARES.map((square) => {
				const pos = tilePositions[square.key];
				return (
					<div
						key={square.key}
						style={{
							width: tileSize,
							height: tileSize,
							marginLeft: -tileSize / 2,
							marginTop: -tileSize / 2,
							borderRadius: tileRadius,
							backgroundColor: square.backgroundColor,
							transform: `translate(${pos.x}px, ${pos.y}px)`,
						}}
						className={`absolute left-1/2 top-1/2 ${square.className}`}
					/>
				);
			})}
			<div
				style={{
					width: tileSize,
					height: tileSize,
					marginLeft: -tileSize / 2,
					marginTop: -tileSize / 2,
					transform: `translate(${tilePositions.gear.x}px, ${tilePositions.gear.y}px) rotate(180deg)`,
				}}
				className="absolute left-1/2 top-1/2 flex items-center justify-center text-[var(--accent-prune)]"
			>
				<Cog
					style={{ width: tileSize, height: tileSize }}
					className="stroke-[1.75]"
				/>
			</div>
		</div>
	);
}
