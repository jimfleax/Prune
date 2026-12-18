/**
 * @file SettingsPreviews.tsx
 * @description Interactive visual preview widgets for theme, density, and reduced-motion settings.
 * @architecture Presentational subcomponents in `src/mainview/features/settings/` driven by `settings-meta.ts` descriptors.
 * @agent_note Scopes `data-theme` and `data-density` attributes locally on preview containers so they reflect real CSS tokens.
 */
import { RotateCcw } from "lucide-react";
import { motion } from "motion/react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { SettingsDto } from "#shared/schemas/system.ts";
import { useContextMenu } from "../../shared-ui/ContextMenu";
import {
	Button,
	MOTION_TOKEN_DEFAULTS,
	PruneNumberFlow,
	readCssDurationMs,
	resolveReducedMotion,
	StatusIndicator,
} from "../../shared-ui/primitives";
import {
	createMotionPreviewState,
	DENSITY_PREVIEW_ROWS,
	getMotionBallAnimationSpec,
	getMotionPreviewDescriptor,
	MOTION_PREVIEW_BALL_SIZE_PX,
	stepMotionPreview,
} from "./settings-meta";

/**
 * Mini Prune interface skeleton scoped directly to `data-theme="dark" | "light"`
 * so both previews accurately reflect Prune's real CSS token palette.
 */
export function ThemeSkeletonPreview({
	theme,
}: {
	theme: SettingsDto["theme"];
}) {
	return (
		<div
			data-theme={theme}
			aria-hidden="true"
			className="overflow-hidden rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-canvas)] text-[var(--ink-primary)] select-none"
		>
			<div className="flex h-[126px]">
				{/* Left sidebar rail */}
				<div className="flex w-[62px] shrink-0 flex-col justify-between border-r border-[var(--border-subtle)] bg-[var(--surface-panel)] p-2">
					<div className="space-y-1.5">
						<div className="mb-2 flex items-center gap-1.5 px-1">
							<span className="h-2.5 w-2.5 rounded-[3px] bg-[var(--accent-prune)]" />
							<span className="h-1.5 w-7 rounded-full bg-[var(--ink-primary)]/75" />
						</div>
						<div className="flex items-center gap-1.5 rounded-[4px] bg-[var(--accent-prune-soft)] px-1.5 py-1">
							<span className="h-1.5 w-1.5 rounded-full bg-[var(--accent-prune)]" />
							<span className="h-1.5 w-7 rounded-full bg-[var(--accent-prune)]" />
						</div>
						<div className="flex items-center gap-1.5 px-1.5 py-0.5">
							<span className="h-1.5 w-1.5 rounded-full bg-[var(--ink-subtle)]" />
							<span className="h-1.5 w-8 rounded-full bg-[var(--ink-muted)]/45" />
						</div>
						<div className="flex items-center gap-1.5 px-1.5 py-0.5">
							<span className="h-1.5 w-1.5 rounded-full bg-[var(--ink-subtle)]" />
							<span className="h-1.5 w-6 rounded-full bg-[var(--ink-muted)]/45" />
						</div>
					</div>
					<div className="flex items-center gap-1 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] px-1.5 py-1">
						<span className="h-1.5 w-1.5 rounded-full bg-[var(--signal-ok)]" />
						<span className="h-1 w-6 rounded-full bg-[var(--ink-muted)]/50" />
					</div>
				</div>

				{/* Main workspace */}
				<div className="flex min-w-0 flex-1 flex-col">
					{/* Top bar */}
					<div className="flex h-7 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--surface-panel)] px-2.5">
						<div className="flex items-center gap-1">
							<span className="h-1.5 w-7 rounded-full bg-[var(--ink-muted)]/55" />
							<span className="h-1.5 w-10 rounded-full bg-[var(--ink-primary)]/70" />
						</div>
						<div className="flex items-center gap-1.5">
							<span className="h-3 w-7 rounded-full bg-[var(--signal-ok-soft)] border border-[var(--signal-ok)]/30" />
							<span className="h-3 w-9 rounded-[4px] bg-[var(--accent-prune)]" />
						</div>
					</div>

					{/* Workspace cards & rows */}
					<div className="flex-1 space-y-2 p-2.5">
						<div className="grid grid-cols-2 gap-2">
							<div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-2">
								<div className="h-1.5 w-9 rounded-full bg-[var(--ink-muted)]/50" />
								<div className="mt-1.5 h-2.5 w-12 rounded-full bg-[var(--ink-primary)]/85" />
							</div>
							<div className="rounded-[4px] border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-2">
								<div className="h-1.5 w-8 rounded-full bg-[var(--ink-muted)]/50" />
								<div className="mt-1.5 h-2.5 w-10 rounded-full bg-[var(--accent-prune)]/85" />
							</div>
						</div>

						<div className="space-y-1.5 rounded-[4px] border border-[var(--border-subtle)] bg-[var(--surface-panel)] p-2">
							<div className="flex items-center justify-between">
								<div className="flex items-center gap-1.5">
									<span className="h-2 w-2 rounded-[2px] bg-[var(--accent-prune)]" />
									<span className="h-1.5 w-16 rounded-full bg-[var(--ink-primary)]/75" />
								</div>
								<span className="h-1.5 w-8 rounded-full bg-[var(--ink-muted)]/55" />
							</div>
							<div className="flex items-center justify-between">
								<div className="flex items-center gap-1.5">
									<span className="h-2 w-2 rounded-[2px] border border-[var(--border-strong)] bg-[var(--surface-recessed)]" />
									<span className="h-1.5 w-14 rounded-full bg-[var(--ink-muted)]/60" />
								</div>
								<span className="h-1.5 w-6 rounded-full bg-[var(--ink-muted)]/45" />
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

/**
 * Realistic Prune list skeleton scoped to `data-density="comfortable" | "compact"`
 * so users see the exact `--row-height` (40px vs 32px) vertical rhythm side-by-side.
 */
export function DensitySkeletonPreview({
	density,
}: {
	density: SettingsDto["density"];
}) {
	return (
		<div
			data-density={density}
			aria-hidden="true"
			className="h-[144px] overflow-hidden rounded-[var(--radius-control)] border border-[var(--border-default)] bg-[var(--surface-canvas)] p-2 select-none"
		>
			<div className="space-y-1.5">
				{DENSITY_PREVIEW_ROWS.map((row, idx) => (
					<div
						key={row.id}
						className="prune-row flex items-center justify-between gap-2 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-elevated)] px-2.5 text-xs"
					>
						<div className="flex min-w-0 items-center gap-2">
							<span
								className={
									idx === 0
										? "h-3 w-3 shrink-0 rounded-[3px] bg-[var(--accent-prune)]"
										: "h-3 w-3 shrink-0 rounded-[3px] border border-[var(--border-strong)] bg-[var(--surface-recessed)]"
								}
							/>
							<span className="truncate text-xs font-medium text-[var(--ink-primary)]">
								{row.label}
							</span>
						</div>
						<span className="shrink-0 font-mono text-xs text-[var(--ink-muted)] tabular">
							{row.sizeLabel}
						</span>
					</div>
				))}
			</div>
		</div>
	);
}

/**
 * Interactive reduced-motion ball track driven by Prune's real CSS tokens
 * (`--duration-micro`, `--duration-panel`, `--duration-number`, `--ease-mechanical`)
 * and `SPRING_TRANSITION` from `shared-ui/primitives`.
 * Triggers on setting change, hover, or Replay click — zero idle CPU burn.
 */
export function MotionBallPreview({
	setting,
}: {
	setting: SettingsDto["reducedMotion"];
}) {
	const { openContextMenu } = useContextMenu();
	const [osReduced, setOsReduced] = useState<boolean>(() => {
		if (typeof window === "undefined" || !window.matchMedia) return false;
		return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
	});
	const [previewState, setPreviewState] = useState(() =>
		createMotionPreviewState(setting),
	);
	const [trackWidth, setTrackWidth] = useState(320);
	const laneRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		if (typeof window === "undefined" || !window.matchMedia) return;
		const mq = window.matchMedia("(prefers-reduced-motion: reduce)");
		setOsReduced(mq.matches);
		const onChange = (ev: MediaQueryListEvent) => setOsReduced(ev.matches);
		mq.addEventListener("change", onChange);
		return () => mq.removeEventListener("change", onChange);
	}, []);

	useEffect(() => {
		const el = laneRef.current;
		if (!el) return;
		const update = () => setTrackWidth(el.clientWidth);
		update();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(update);
		observer.observe(el);
		return () => observer.disconnect();
	}, []);

	const isReducedNow = resolveReducedMotion(setting, osReduced);

	const descriptor = getMotionPreviewDescriptor(setting, osReduced, {
		panelMs: isReducedNow
			? MOTION_TOKEN_DEFAULTS.reducedPanelMs
			: readCssDurationMs("--duration-panel", MOTION_TOKEN_DEFAULTS.panelMs),
		microMs: isReducedNow
			? MOTION_TOKEN_DEFAULTS.reducedMicroMs
			: readCssDurationMs("--duration-micro", MOTION_TOKEN_DEFAULTS.microMs),
		numberMs: isReducedNow
			? MOTION_TOKEN_DEFAULTS.reducedNumberMs
			: readCssDurationMs("--duration-number", MOTION_TOKEN_DEFAULTS.numberMs),
	});

	const triggerPreview = useCallback(() => {
		setPreviewState((prev) => stepMotionPreview(prev, { type: "replay" }));
	}, []);

	useEffect(() => {
		setPreviewState((prev) =>
			stepMotionPreview(prev, { type: "setting", setting }),
		);
	}, [setting]);

	const ballSpec = getMotionBallAnimationSpec(
		descriptor,
		previewState.atEnd,
		trackWidth,
		previewState.runCount,
	);

	return (
		<div className="space-y-2.5 rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-recessed)] p-3.5">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<div className="flex flex-wrap items-center gap-2">
					<StatusIndicator tone={descriptor.tone}>
						{descriptor.effectiveLabel}
					</StatusIndicator>
					<span className="font-mono text-xs text-[var(--ink-muted)] tabular">
						{descriptor.tokenSummary}
					</span>
				</div>
				<Button
					type="button"
					size="sm"
					variant="secondary"
					onClick={triggerPreview}
				>
					<RotateCcw className="h-3 w-3" />
					Replay
				</Button>
			</div>

			{/* Interactive motion track */}
			{/* biome-ignore lint/a11y/useKeyWithClickEvents: Replay button handles keyboard activation */}
			{/* biome-ignore lint/a11y/noStaticElementInteractions: hover/click preview lane */}
			<div
				onMouseEnter={triggerPreview}
				onClick={triggerPreview}
				onContextMenu={(e) =>
					openContextMenu(
						e,
						[
							{
								id: "motion-preview-replay",
								label: "Replay Motion Preview",
								icon: <RotateCcw className="h-3.5 w-3.5" />,
								onSelect: triggerPreview,
							},
						],
						{ ariaLabel: "Motion preview menu" },
					)
				}
				className="cursor-pointer rounded-[var(--radius-control)] border border-[var(--border-subtle)] bg-[var(--surface-panel)] px-3.5 py-3"
			>
				<div ref={laneRef} className="relative flex h-6 w-full items-center">
					{/* Guide rail & endpoints */}
					<div className="absolute inset-x-2 top-1/2 h-px -translate-y-1/2 border-t border-dashed border-[var(--border-strong)]" />
					<span className="absolute left-0 top-1/2 h-2 w-2 -translate-y-1/2 rounded-full border border-[var(--border-strong)] bg-[var(--surface-recessed)]" />
					<span className="absolute right-0 top-1/2 h-2 w-2 -translate-y-1/2 rounded-full border border-[var(--border-strong)] bg-[var(--surface-recessed)]" />

					{/* Animated indicator ball */}
					<motion.div
						key={ballSpec.motionKey}
						initial={ballSpec.initial}
						animate={ballSpec.animate}
						transition={ballSpec.transition}
						style={{
							width: MOTION_PREVIEW_BALL_SIZE_PX,
							height: MOTION_PREVIEW_BALL_SIZE_PX,
						}}
						className="relative z-10 rounded-full bg-[var(--accent-prune)] ring-4 ring-[var(--accent-prune-soft)]"
					/>
				</div>

				<div className="mt-2 flex items-center justify-between font-mono text-xs text-[var(--ink-muted)] tabular">
					<span>{ballSpec.endpointLabel}</span>
					<span>
						Number tick:{" "}
						<PruneNumberFlow
							value={ballSpec.tickTargetMs}
							reducedMotion={setting}
						/>
						ms
					</span>
				</div>
			</div>
		</div>
	);
}
