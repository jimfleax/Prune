/**
 * @file one-tap-machine.test.ts
 * @description Unit tests for the `one-tap-machine` state machine transitions, timers, and reduced-motion timings.
 * @architecture Verifies pure state transitions for `idle -> scanning -> optimizing -> completing -> idle` in Bun.
 * @agent_note Run with `bun run test`; keep all assertions pure without React or DOM timers.
 */
import { describe, expect, test } from "bun:test";
import type { OneTapOptimizeReport } from "#shared/schemas/overview.ts";
import {
	createInitialOneTapState,
	getOneTapTimings,
	OPTIMIZE_MIN_SCAN_MS,
	OPTIMIZE_PROGRESS_SETTLE_MS,
	OPTIMIZE_TICK_DWELL_MS,
	REDUCED_MIN_SCAN_MS,
	REDUCED_PROGRESS_SETTLE_MS,
	REDUCED_TICK_DWELL_MS,
	transitionOneTap,
} from "./one-tap-machine";

function makeReport(
	overrides: Partial<OneTapOptimizeReport> = {},
): OneTapOptimizeReport {
	return {
		jobId: "job-1",
		phase: "scanning",
		progressPct: 10,
		currentStepId: "scan_diagnose",
		steps: [],
		updatedPackagesCount: 0,
		freedBytes: 0,
		skippedCount: 0,
		failedCount: 0,
		noOp: false,
		startedAt: 1000,
		...overrides,
	};
}

describe("one-tap-machine", () => {
	test("getOneTapTimings returns standard and reducedMotion timings", () => {
		expect(getOneTapTimings(false)).toEqual({
			minScanMs: OPTIMIZE_MIN_SCAN_MS,
			settleMs: OPTIMIZE_PROGRESS_SETTLE_MS,
			dwellMs: OPTIMIZE_TICK_DWELL_MS,
		});
		expect(getOneTapTimings(true)).toEqual({
			minScanMs: REDUCED_MIN_SCAN_MS,
			settleMs: REDUCED_PROGRESS_SETTLE_MS,
			dwellMs: REDUCED_TICK_DWELL_MS,
		});
	});

	test("drives full lifecycle idle -> scanning -> optimizing -> completing -> idle", () => {
		let cur = createInitialOneTapState();
		expect(cur.phase).toBe("idle");
		expect(cur.minScanElapsed).toBe(true);

		// Start
		let res = transitionOneTap(cur, { type: "START", reducedMotion: false });
		cur = res.state;
		expect(cur.phase).toBe("scanning");
		expect(cur.minScanElapsed).toBe(false);
		expect(cur.pendingTimer).toEqual({
			kind: "minScan",
			delayMs: OPTIMIZE_MIN_SCAN_MS,
		});
		expect(res.effects).toEqual([{ type: "emitRipple" }]);

		// Duplicate START or active job guard does nothing
		const dupStart = transitionOneTap(cur, {
			type: "START",
			reducedMotion: false,
		});
		expect(dupStart.state).toBe(cur);
		expect(dupStart.effects).toEqual([]);

		// Optimizing progress before minScanElapsed stays in scanning
		res = transitionOneTap(cur, {
			type: "REPORT_RECEIVED",
			report: makeReport({ phase: "optimizing", progressPct: 45 }),
			reducedMotion: false,
		});
		cur = res.state;
		expect(cur.phase).toBe("scanning");
		expect(cur.lastProgressPct).toBe(45);
		expect(res.effects).toEqual([{ type: "emitRipple" }]);

		// Min scan timer elapses -> enters optimizing
		res = transitionOneTap(cur, {
			type: "MIN_SCAN_ELAPSED",
			reducedMotion: false,
		});
		cur = res.state;
		expect(cur.phase).toBe("optimizing");
		expect(cur.minScanElapsed).toBe(true);
		expect(cur.pendingTimer).toBeNull();
		expect(res.effects).toEqual([]);

		// Completed report arrives -> schedules settle timer
		const completedReport = makeReport({
			phase: "completed",
			progressPct: 100,
			freedBytes: 1024,
			finishedAt: 2000,
		});
		res = transitionOneTap(cur, {
			type: "REPORT_RECEIVED",
			report: completedReport,
			reducedMotion: false,
		});
		cur = res.state;
		expect(cur.phase).toBe("optimizing");
		expect(cur.handledTerminalJobId).toBe("job-1");
		expect(cur.pendingTimer).toEqual({
			kind: "settle",
			delayMs: OPTIMIZE_PROGRESS_SETTLE_MS,
		});

		// Duplicate completed report for same jobId is ignored for timer scheduling
		const dupCompleted = transitionOneTap(cur, {
			type: "REPORT_RECEIVED",
			report: completedReport,
			reducedMotion: false,
		});
		expect(dupCompleted.state.pendingTimer).toBe(cur.pendingTimer);

		// Settle timer elapses -> enters completing, schedules dwell timer, emits ripple + refresh
		res = transitionOneTap(cur, {
			type: "SETTLE_ELAPSED",
			reducedMotion: false,
		});
		cur = res.state;
		expect(cur.phase).toBe("completing");
		expect(cur.pendingTimer).toEqual({
			kind: "dwell",
			delayMs: OPTIMIZE_TICK_DWELL_MS,
		});
		expect(res.effects).toEqual([
			{ type: "emitRipple" },
			{ type: "refreshOverview" },
		]);

		// Dwell timer elapses -> returns to idle with completionBanner
		res = transitionOneTap(cur, { type: "DWELL_ELAPSED" });
		cur = res.state;
		expect(cur.phase).toBe("idle");
		expect(cur.pendingTimer).toBeNull();
		expect(cur.completionBanner).toEqual(completedReport);
		expect(res.effects).toEqual([]);
	});

	test("uses reducedMotion timings across start, settle, and dwell", () => {
		let cur = createInitialOneTapState();
		cur = transitionOneTap(cur, { type: "START", reducedMotion: true }).state;
		expect(cur.pendingTimer).toEqual({
			kind: "minScan",
			delayMs: REDUCED_MIN_SCAN_MS,
		});

		cur = transitionOneTap(cur, {
			type: "MIN_SCAN_ELAPSED",
			reducedMotion: true,
		}).state;
		cur = transitionOneTap(cur, {
			type: "REPORT_RECEIVED",
			report: makeReport({ phase: "completed", progressPct: 100 }),
			reducedMotion: true,
		}).state;
		expect(cur.pendingTimer).toEqual({
			kind: "settle",
			delayMs: REDUCED_PROGRESS_SETTLE_MS,
		});

		cur = transitionOneTap(cur, {
			type: "SETTLE_ELAPSED",
			reducedMotion: true,
		}).state;
		expect(cur.pendingTimer).toEqual({
			kind: "dwell",
			delayMs: REDUCED_TICK_DWELL_MS,
		});
	});

	test("holds fast completion until minScanElapsed, then settles through optimizing", () => {
		let cur = transitionOneTap(createInitialOneTapState(), {
			type: "START",
			reducedMotion: false,
		}).state;

		const completed = makeReport({
			phase: "completed",
			progressPct: 100,
			noOp: true,
		});
		cur = transitionOneTap(cur, {
			type: "REPORT_RECEIVED",
			report: completed,
			reducedMotion: false,
		}).state;
		expect(cur.phase).toBe("scanning");
		expect(cur.pendingTimer?.kind).toBe("minScan");

		cur = transitionOneTap(cur, {
			type: "MIN_SCAN_ELAPSED",
			reducedMotion: false,
		}).state;
		expect(cur.phase).toBe("optimizing");
		expect(cur.minScanElapsed).toBe(true);
		expect(cur.handledTerminalJobId).toBe("job-1");
		expect(cur.pendingTimer).toEqual({
			kind: "settle",
			delayMs: OPTIMIZE_PROGRESS_SETTLE_MS,
		});
	});

	test("handles DISMISS_COMPLETING, DISMISS_BANNER, START guard, and START_FAILED", () => {
		const initial = createInitialOneTapState();
		const blocked = transitionOneTap(initial, {
			type: "START",
			reducedMotion: false,
			hasActiveJob: true,
		});
		expect(blocked.state.phase).toBe("idle");
		expect(blocked.effects).toEqual([]);

		// START_FAILED resets scanning back to idle
		let cur = transitionOneTap(initial, {
			type: "START",
			reducedMotion: false,
		}).state;
		cur = transitionOneTap(cur, { type: "START_FAILED" }).state;
		expect(cur.phase).toBe("idle");
		expect(cur.minScanElapsed).toBe(true);
		expect(cur.pendingTimer).toBeNull();

		// Completing dismissal sets banner and refreshes overview
		const completed = makeReport({ phase: "completed", progressPct: 100 });
		cur = {
			...initial,
			phase: "completing",
			report: completed,
			pendingTimer: { kind: "dwell", delayMs: OPTIMIZE_TICK_DWELL_MS },
		};
		const dismissed = transitionOneTap(cur, { type: "DISMISS_COMPLETING" });
		expect(dismissed.state.phase).toBe("idle");
		expect(dismissed.state.pendingTimer).toBeNull();
		expect(dismissed.state.completionBanner).toEqual(completed);
		expect(dismissed.effects).toEqual([{ type: "refreshOverview" }]);

		const bannerCleared = transitionOneTap(dismissed.state, {
			type: "DISMISS_BANNER",
		});
		expect(bannerCleared.state.completionBanner).toBeNull();
	});

	test("re-syncs activeOneTapJob cleanly across mount, matching report, and race guard", () => {
		// Re-sync without report -> scanning with minScanElapsed: true
		let cur = transitionOneTap(createInitialOneTapState(), {
			type: "RESYNC_ACTIVE_JOB",
			jobId: "job-active",
		}).state;
		expect(cur.phase).toBe("scanning");
		expect(cur.minScanElapsed).toBe(true);
		expect(cur.activeJobId).toBe("job-active");

		// Hydrating stale report for old job is ignored while active job differs
		cur = transitionOneTap(cur, {
			type: "HYDRATE_REPORT",
			report: makeReport({ jobId: "job-old", phase: "completed" }),
			reducedMotion: false,
		}).state;
		expect(cur.report).toBeNull();
		expect(cur.phase).toBe("scanning");

		// Hydrating matching optimizing report advances to optimizing
		cur = transitionOneTap(cur, {
			type: "HYDRATE_REPORT",
			report: makeReport({
				jobId: "job-active",
				phase: "optimizing",
				progressPct: 60,
			}),
			reducedMotion: false,
		}).state;
		expect(cur.phase).toBe("optimizing");
		expect(cur.lastProgressPct).toBe(60);

		// Re-sync when matching optimizing report already hydrated while idle
		const preHydrated = transitionOneTap(createInitialOneTapState(), {
			type: "HYDRATE_REPORT",
			report: makeReport({ jobId: "job-2", phase: "optimizing" }),
			reducedMotion: false,
		}).state;
		expect(preHydrated.phase).toBe("idle");
		const resynced = transitionOneTap(preHydrated, {
			type: "RESYNC_ACTIVE_JOB",
			jobId: "job-2",
		}).state;
		expect(resynced.phase).toBe("optimizing");
		expect(resynced.minScanElapsed).toBe(true);

		// Re-sync for new job clears stale report from old job
		const resyncedNew = transitionOneTap(preHydrated, {
			type: "RESYNC_ACTIVE_JOB",
			jobId: "job-3",
		}).state;
		expect(resyncedNew.phase).toBe("scanning");
		expect(resyncedNew.report).toBeNull();
	});

	test("tears down cleanly on failed or cancelled without duplicate error alerts", () => {
		for (const terminalPhase of ["failed", "cancelled"] as const) {
			let cur = transitionOneTap(createInitialOneTapState(), {
				type: "START",
				reducedMotion: false,
			}).state;

			const res = transitionOneTap(cur, {
				type: "REPORT_RECEIVED",
				report: makeReport({
					jobId: "job-term",
					phase: terminalPhase,
					errorCode: "CommandFailed",
					errorMessage: "Package lock failed",
				}),
				reducedMotion: false,
			});
			cur = res.state;
			expect(cur.phase).toBe("idle");
			expect(cur.minScanElapsed).toBe(true);
			expect(cur.pendingTimer).toBeNull();
			expect(cur.handledTerminalJobId).toBe("job-term");
			expect(cur.activeJobId).toBeNull();
			expect(res.effects).toEqual([{ type: "refreshOverview" }]);

			// Resync guard prevents re-entering focus mode if jobUpdated lags behind
			const resyncBlocked = transitionOneTap(cur, {
				type: "RESYNC_ACTIVE_JOB",
				jobId: "job-term",
			});
			expect(resyncBlocked.state.phase).toBe("idle");

			// Subsequent JOB_TERMINATED for same jobId is deduplicated
			const dupJobTerm = transitionOneTap(cur, {
				type: "JOB_TERMINATED",
				jobId: "job-term",
			});
			expect(dupJobTerm.effects).toEqual([]);
		}

		// JOB_TERMINATED also tears down active job when no progress report arrived
		const cur = transitionOneTap(createInitialOneTapState(), {
			type: "START",
			reducedMotion: false,
		}).state;
		const termRes = transitionOneTap(cur, {
			type: "JOB_TERMINATED",
			jobId: "job-queued-cancel",
		});
		expect(termRes.state.phase).toBe("idle");
		expect(termRes.state.pendingTimer).toBeNull();
		expect(termRes.state.handledTerminalJobId).toBe("job-queued-cancel");
		expect(termRes.effects).toEqual([{ type: "refreshOverview" }]);
	});
});
