/**
 * @file one-tap-machine.ts
 * @description Pure deterministic state machine governing the One-Tap Optimize button lifecycle, timers, and side-effect descriptors.
 * @architecture Decoupled state machine in `src/mainview/features/overview/` consumed by `OverviewPanel` and unit-tested in Bun.
 * @agent_note Never introduce `setTimeout` or React state here; return `pendingTimer` and `effects` for the caller to schedule.
 */
import type { OneTapOptimizeReport } from "#shared/schemas/overview.ts";

type OneTapButtonPhase = "idle" | "scanning" | "optimizing" | "completing";

type OneTapTimerKind = "minScan" | "settle" | "dwell";

interface OneTapPendingTimer {
	kind: OneTapTimerKind;
	delayMs: number;
}

export interface OneTapTimings {
	minScanMs: number;
	settleMs: number;
	dwellMs: number;
}

type OneTapEffect = { type: "emitRipple" } | { type: "refreshOverview" };

export interface OneTapMachineState {
	phase: OneTapButtonPhase;
	minScanElapsed: boolean;
	report: OneTapOptimizeReport | null;
	completionBanner: OneTapOptimizeReport | null;
	handledTerminalJobId: string | null;
	activeJobId: string | null;
	lastProgressPct: number;
	pendingTimer: OneTapPendingTimer | null;
}

export type OneTapMachineEvent =
	| { type: "START"; reducedMotion: boolean; hasActiveJob?: boolean }
	| { type: "START_FAILED" }
	| {
			type: "HYDRATE_REPORT";
			report: OneTapOptimizeReport;
			reducedMotion: boolean;
	  }
	| {
			type: "REPORT_RECEIVED";
			report: OneTapOptimizeReport;
			reducedMotion: boolean;
	  }
	| { type: "RESYNC_ACTIVE_JOB"; jobId: string }
	| { type: "MIN_SCAN_ELAPSED"; reducedMotion: boolean }
	| { type: "SETTLE_ELAPSED"; reducedMotion: boolean }
	| { type: "DWELL_ELAPSED" }
	| { type: "JOB_TERMINATED"; jobId: string }
	| { type: "DISMISS_COMPLETING" }
	| { type: "DISMISS_BANNER" };

export interface OneTapTransitionResult {
	state: OneTapMachineState;
	effects: OneTapEffect[];
}

export const OPTIMIZE_MIN_SCAN_MS = 950;
export const OPTIMIZE_PROGRESS_SETTLE_MS = 320;
export const OPTIMIZE_TICK_DWELL_MS = 2500;

export const REDUCED_MIN_SCAN_MS = 80;
export const REDUCED_PROGRESS_SETTLE_MS = 80;
export const REDUCED_TICK_DWELL_MS = 900;

/** Returns phase transition dwell/settle timings honoring reduced-motion preference. */
export function getOneTapTimings(reducedMotion: boolean): OneTapTimings {
	if (reducedMotion) {
		return {
			minScanMs: REDUCED_MIN_SCAN_MS,
			settleMs: REDUCED_PROGRESS_SETTLE_MS,
			dwellMs: REDUCED_TICK_DWELL_MS,
		};
	}
	return {
		minScanMs: OPTIMIZE_MIN_SCAN_MS,
		settleMs: OPTIMIZE_PROGRESS_SETTLE_MS,
		dwellMs: OPTIMIZE_TICK_DWELL_MS,
	};
}

/** Creates the initial idle state for the One-Tap optimization flow. */
export function createInitialOneTapState(): OneTapMachineState {
	return {
		phase: "idle",
		minScanElapsed: true,
		report: null,
		completionBanner: null,
		handledTerminalJobId: null,
		activeJobId: null,
		lastProgressPct: 0,
		pendingTimer: null,
	};
}

function advanceWithReport(
	state: OneTapMachineState,
	report: OneTapOptimizeReport,
	reducedMotion: boolean,
	effects: OneTapEffect[],
): OneTapTransitionResult {
	const isTerminal =
		report.phase === "completed" ||
		report.phase === "failed" ||
		report.phase === "cancelled";
	const nextActiveJobId = isTerminal ? null : report.jobId;

	if (
		(report.phase === "failed" || report.phase === "cancelled") &&
		(state.phase === "scanning" || state.phase === "optimizing") &&
		state.handledTerminalJobId !== report.jobId
	) {
		effects.push({ type: "refreshOverview" });
		return {
			state: {
				...state,
				phase: "idle",
				minScanElapsed: true,
				report,
				handledTerminalJobId: report.jobId,
				activeJobId: null,
				pendingTimer: null,
			},
			effects,
		};
	}

	if (state.phase === "scanning" && state.minScanElapsed) {
		if (report.phase === "optimizing") {
			return {
				state: {
					...state,
					phase: "optimizing",
					report,
					activeJobId: nextActiveJobId,
				},
				effects,
			};
		}
		if (
			report.phase === "completed" &&
			state.handledTerminalJobId !== report.jobId
		) {
			const timings = getOneTapTimings(reducedMotion);
			return {
				state: {
					...state,
					phase: "optimizing",
					report,
					handledTerminalJobId: report.jobId,
					activeJobId: null,
					pendingTimer: { kind: "settle", delayMs: timings.settleMs },
				},
				effects,
			};
		}
	}

	if (
		state.phase === "optimizing" &&
		report.phase === "completed" &&
		state.handledTerminalJobId !== report.jobId
	) {
		const timings = getOneTapTimings(reducedMotion);
		return {
			state: {
				...state,
				report,
				handledTerminalJobId: report.jobId,
				activeJobId: null,
				pendingTimer: { kind: "settle", delayMs: timings.settleMs },
			},
			effects,
		};
	}

	return {
		state: {
			...state,
			report,
			activeJobId:
				state.phase === "idle" || state.phase === "completing"
					? state.activeJobId
					: nextActiveJobId,
		},
		effects,
	};
}

function handleStart(
	state: OneTapMachineState,
	reducedMotion: boolean,
	hasActiveJob?: boolean,
): OneTapTransitionResult {
	if (state.phase !== "idle" || hasActiveJob) {
		return { state, effects: [] };
	}
	const timings = getOneTapTimings(reducedMotion);
	return {
		state: {
			phase: "scanning",
			minScanElapsed: false,
			report: null,
			completionBanner: null,
			handledTerminalJobId: null,
			activeJobId: null,
			lastProgressPct: 0,
			pendingTimer: { kind: "minScan", delayMs: timings.minScanMs },
		},
		effects: [{ type: "emitRipple" }],
	};
}

function handleMinScanElapsed(
	state: OneTapMachineState,
	reducedMotion: boolean,
): OneTapTransitionResult {
	if (state.phase !== "scanning") {
		return { state, effects: [] };
	}
	const report = state.report;
	if (report?.phase === "optimizing") {
		return {
			state: {
				...state,
				phase: "optimizing",
				minScanElapsed: true,
				pendingTimer: null,
			},
			effects: [],
		};
	}
	if (
		report?.phase === "completed" &&
		state.handledTerminalJobId !== report.jobId
	) {
		const timings = getOneTapTimings(reducedMotion);
		return {
			state: {
				...state,
				phase: "optimizing",
				minScanElapsed: true,
				handledTerminalJobId: report.jobId,
				activeJobId: null,
				pendingTimer: { kind: "settle", delayMs: timings.settleMs },
			},
			effects: [],
		};
	}
	return {
		state: {
			...state,
			minScanElapsed: true,
			pendingTimer: null,
		},
		effects: [],
	};
}

function handleResyncActiveJob(
	state: OneTapMachineState,
	jobId: string,
): OneTapTransitionResult {
	if (state.phase !== "idle" || state.handledTerminalJobId === jobId) {
		return { state, effects: [] };
	}
	const matchingReport = state.report?.jobId === jobId ? state.report : null;
	return {
		state: {
			...state,
			phase: matchingReport?.phase === "optimizing" ? "optimizing" : "scanning",
			minScanElapsed: true,
			activeJobId: jobId,
			report: matchingReport,
			lastProgressPct: matchingReport?.progressPct ?? 0,
			pendingTimer: null,
		},
		effects: [],
	};
}

/** Pure transition function driving the One-Tap optimization UI state machine. */
export function transitionOneTap(
	state: OneTapMachineState,
	event: OneTapMachineEvent,
): OneTapTransitionResult {
	switch (event.type) {
		case "START":
			return handleStart(state, event.reducedMotion, event.hasActiveJob);

		case "START_FAILED":
			if (state.phase !== "scanning") {
				return { state, effects: [] };
			}
			return {
				state: {
					...state,
					phase: "idle",
					minScanElapsed: true,
					activeJobId: null,
					pendingTimer: null,
				},
				effects: [],
			};

		case "HYDRATE_REPORT": {
			if (state.report !== null) {
				return { state, effects: [] };
			}
			if (
				state.activeJobId !== null &&
				event.report.jobId !== state.activeJobId
			) {
				return { state, effects: [] };
			}
			if (state.phase === "idle") {
				return {
					state: { ...state, report: event.report },
					effects: [],
				};
			}
			return advanceWithReport(
				{
					...state,
					lastProgressPct: Math.max(
						state.lastProgressPct,
						event.report.progressPct,
					),
				},
				event.report,
				event.reducedMotion,
				[],
			);
		}

		case "REPORT_RECEIVED": {
			const effects: OneTapEffect[] = [];
			const nextProgress = Math.max(
				state.lastProgressPct,
				event.report.progressPct,
			);
			if (
				event.report.progressPct > state.lastProgressPct &&
				event.report.phase === "optimizing"
			) {
				effects.push({ type: "emitRipple" });
			}
			return advanceWithReport(
				{ ...state, lastProgressPct: nextProgress },
				event.report,
				event.reducedMotion,
				effects,
			);
		}

		case "RESYNC_ACTIVE_JOB":
			return handleResyncActiveJob(state, event.jobId);

		case "MIN_SCAN_ELAPSED":
			return handleMinScanElapsed(state, event.reducedMotion);

		case "SETTLE_ELAPSED": {
			if (state.phase !== "optimizing") {
				return { state, effects: [] };
			}
			const timings = getOneTapTimings(event.reducedMotion);
			return {
				state: {
					...state,
					phase: "completing",
					pendingTimer: { kind: "dwell", delayMs: timings.dwellMs },
				},
				effects: [{ type: "emitRipple" }, { type: "refreshOverview" }],
			};
		}

		case "DWELL_ELAPSED":
			if (state.phase !== "completing") {
				return { state, effects: [] };
			}
			return {
				state: {
					...state,
					phase: "idle",
					completionBanner:
						state.report?.phase === "completed"
							? state.report
							: state.completionBanner,
					pendingTimer: null,
				},
				effects: [],
			};

		case "JOB_TERMINATED":
			if (
				(state.phase !== "scanning" && state.phase !== "optimizing") ||
				state.handledTerminalJobId === event.jobId ||
				(state.activeJobId !== null && state.activeJobId !== event.jobId)
			) {
				return { state, effects: [] };
			}
			return {
				state: {
					...state,
					phase: "idle",
					minScanElapsed: true,
					handledTerminalJobId: event.jobId,
					activeJobId: null,
					pendingTimer: null,
				},
				effects: [{ type: "refreshOverview" }],
			};

		case "DISMISS_COMPLETING":
			if (state.phase !== "completing") {
				return { state, effects: [] };
			}
			return {
				state: {
					...state,
					phase: "idle",
					completionBanner:
						state.report?.phase === "completed"
							? state.report
							: state.completionBanner,
					pendingTimer: null,
				},
				effects: [{ type: "refreshOverview" }],
			};

		case "DISMISS_BANNER":
			if (state.completionBanner === null) {
				return { state, effects: [] };
			}
			return {
				state: { ...state, completionBanner: null },
				effects: [],
			};
	}
}
