/**
 * @file jobs.ts
 * @description Lane-based background job scheduler (`JobSupervisor`) with `lockScope` mutual exclusion, deduplication, and commit-guarded cancellation.
 * @architecture Core engine component in `src/bun/engine/` persisting job state/logs to `PruneDatabase` and streaming updates via `EngineEventBus`.
 * @agent_note Never import `domains/` here; jobs must check `isJobCancelled(ctx)` and call `ctx.markCommitted()` before irreversible commits.
 */

import { randomUUID } from "node:crypto";
import { AppError } from "#shared/errors.ts";
import type {
	CancelMode,
	DomainId,
	JobLane,
	JobLockScope,
	JobPhase,
	JobRecord,
	JobSubmitResult,
} from "#shared/schemas/system.ts";
import type { PruneDatabase } from "./db";
import type { EngineEventBus } from "./event-bus";

const LANE_CONCURRENCY: Record<JobLane, number> = {
	telemetry: 1,
	scan: 1,
	probe: 2,
	mutation: 1,
};
const MAX_QUEUE_PER_LANE = 10;
const MAX_LOG_LINES_PER_JOB = 2000;

/** Execution context passed to each running job's `run` callback. */
export interface JobExecutionContext {
	jobId: string;
	signal: AbortSignal;
	isCancelled?: () => boolean;
	setProgress: (pct: number) => void;
	setPhase: (phase: JobPhase, cancelMode?: CancelMode) => void;
	deferCancel: () => void;
	markCommitted?: () => void;
	log: (stream: "stdout" | "stderr" | "meta", line: string) => void;
}

/**
 * Returns true when a job should be treated as cancelled, respecting
 * commit-guarded deferred cancellations (`ctx.isCancelled`) while still
 * recognizing explicit `AppError("Cancelled")` errors.
 */
export function isJobCancelled(
	ctx: Pick<JobExecutionContext, "isCancelled" | "signal">,
	err?: unknown,
): boolean {
	return (
		(ctx.isCancelled?.() ?? ctx.signal.aborted) ||
		(err instanceof AppError && err.code === "Cancelled")
	);
}

/** Submission descriptor for queuing a new background job on `JobSupervisor`. */
export interface SubmitJobRequest {
	domain: DomainId;
	kind: string;
	lane: JobLane;
	lockScope?: JobLockScope;
	dedupeKey?: string;
	argvPreview?: string[];
	needsPackageLock?: boolean;
	priority?: boolean;
	onCancel?: () => Promise<void> | void;
	run: (ctx: JobExecutionContext) => Promise<void>;
}

interface QueuedEntry {
	record: JobRecord;
	lockScope: JobLockScope;
	onCancel?: () => Promise<void> | void;
	run: (ctx: JobExecutionContext) => Promise<void>;
}

interface ActiveEntry {
	record: JobRecord;
	controller: AbortController;
	onCancel?: () => Promise<void> | void;
	logSeq: number;
	cancelDeferred: boolean;
	done: Promise<void>;
	commitGuardWaiters: Set<() => void>;
}

/** Schedules, deduplicates, and supervises background jobs across concurrency-bounded lanes. */
export class JobSupervisor {
	private readonly db: PruneDatabase;
	private readonly bus: EngineEventBus;
	private readonly queues = new Map<JobLane, QueuedEntry[]>();
	private readonly active = new Map<string, ActiveEntry>();
	private readonly runningByLane = new Map<JobLane, Set<string>>();
	private readonly commitWaiters: Array<() => void> = [];
	private readonly commitGuardListeners = new Set<(active: boolean) => void>();
	private lastCommitGuarded = false;

	constructor(db: PruneDatabase, bus: EngineEventBus) {
		this.db = db;
		this.bus = bus;
		for (const lane of ["telemetry", "scan", "probe", "mutation"] as const) {
			this.queues.set(lane, []);
			this.runningByLane.set(lane, new Set());
		}
	}

	reconcileOnStartup(): { interruptedJobs: number } {
		return { interruptedJobs: this.db.interruptStaleJobs() };
	}

	submit(req: SubmitJobRequest): JobSubmitResult {
		if (req.dedupeKey) {
			for (const entry of this.active.values()) {
				if (entry.record.dedupeKey === req.dedupeKey) {
					return { jobId: entry.record.id, deduplicated: true };
				}
			}
			for (const q of this.queues.values()) {
				const match = q.find((item) => item.record.dedupeKey === req.dedupeKey);
				if (match) {
					return { jobId: match.record.id, deduplicated: true };
				}
			}
		}

		const queue = this.queues.get(req.lane);
		if (!queue) {
			throw new AppError("ValidationError", `Unknown lane: ${req.lane}`);
		}
		if (!req.priority && queue.length >= MAX_QUEUE_PER_LANE) {
			throw new AppError(
				"QueueFull",
				`Job queue for '${req.lane}' is full (max ${MAX_QUEUE_PER_LANE})`,
			);
		}

		const lockScope: JobLockScope =
			req.lockScope ?? (req.needsPackageLock ? "pkg-db" : "none");
		const now = Date.now();
		const job: JobRecord = {
			id: `job_${randomUUID()}`,
			domain: req.domain,
			kind: req.kind,
			lane: req.lane,
			lockScope,
			status: "queued",
			cancelMode: "immediate",
			dedupeKey: req.dedupeKey,
			progressPct: 0,
			argvPreview: req.argvPreview ?? [],
			createdAt: now,
		};

		this.db.insertJob({ ...job, ownerPid: process.pid });

		this.bus.publishJobUpdated(job);
		const queuedItem: QueuedEntry = {
			record: job,
			lockScope,
			onCancel: req.onCancel,
			run: req.run,
		};
		if (req.priority) {
			queue.unshift(queuedItem);
		} else {
			queue.push(queuedItem);
		}

		this.pumpLane(req.lane);
		return { jobId: job.id, deduplicated: false };
	}

	hasActiveCommitGuardedJob(): boolean {
		for (const entry of this.active.values()) {
			if (entry.record.cancelMode === "commit-guarded") {
				return true;
			}
		}
		return false;
	}

	waitForCommitGuardedJobs(): Promise<void> {
		if (!this.hasActiveCommitGuardedJob()) {
			return Promise.resolve();
		}
		return new Promise((resolve) => {
			this.commitWaiters.push(resolve);
		});
	}

	onCommitGuardChanged(listener: (active: boolean) => void): () => void {
		this.commitGuardListeners.add(listener);
		return () => {
			this.commitGuardListeners.delete(listener);
		};
	}

	async cancelJob(jobId: string): Promise<JobRecord> {
		const activeEntry = this.active.get(jobId);
		if (activeEntry) {
			if (activeEntry.record.cancelMode === "commit-guarded") {
				throw new AppError(
					"CommitGuarded",
					"Cannot cancel while a critical package or firmware commit is in progress",
				);
			}
			activeEntry.cancelDeferred = false;
			activeEntry.record.status = "cancelling";
			this.persistStatus(activeEntry.record);
			this.bus.publishJobUpdated({ ...activeEntry.record });
			if (activeEntry.onCancel) {
				await activeEntry.onCancel();
			} else {
				activeEntry.controller.abort();
			}
			return { ...activeEntry.record };
		}

		for (const [lane, q] of this.queues.entries()) {
			const idx = q.findIndex((item) => item.record.id === jobId);
			if (idx !== -1) {
				const [removed] = q.splice(idx, 1);
				if (removed) {
					removed.record.status = "cancelled";
					removed.record.finishedAt = Date.now();
					this.persistStatus(removed.record);
					this.bus.publishJobUpdated({ ...removed.record });
					this.pumpLane(lane);
					return { ...removed.record };
				}
			}
		}

		const existing = this.db.getJob(jobId);
		if (!existing) {
			throw new AppError("NotFound", `Job '${jobId}' not found`);
		}
		return existing;
	}

	async cancelAllOnShutdown(): Promise<void> {
		while (true) {
			let drainedAny = false;
			for (const q of this.queues.values()) {
				if (q.length > 0) {
					drainedAny = true;
				}
				for (const item of q) {
					item.record.status = "cancelled";
					item.record.finishedAt = Date.now();
					this.persistStatus(item.record);
					this.bus.publishJobUpdated({ ...item.record });
				}
				q.length = 0;
			}

			const immediateEntries = [...this.active.values()].filter(
				(entry) => entry.record.cancelMode === "immediate",
			);
			if (!drainedAny && immediateEntries.length === 0) {
				break;
			}

			for (const entry of immediateEntries) {
				if (
					this.active.get(entry.record.id) !== entry ||
					entry.record.cancelMode !== "immediate"
				) {
					continue;
				}
				entry.cancelDeferred = false;
				if (entry.record.status !== "cancelling") {
					entry.record.status = "cancelling";
					this.persistStatus(entry.record);
					this.bus.publishJobUpdated({ ...entry.record });
				}
				if (entry.onCancel) {
					try {
						await entry.onCancel();
					} catch {
						if (!entry.controller.signal.aborted) {
							entry.controller.abort();
						}
					}
				} else if (!entry.controller.signal.aborted) {
					entry.controller.abort();
				}
			}

			const pendingWaits = immediateEntries
				.filter(
					(entry) =>
						this.active.get(entry.record.id) === entry &&
						entry.record.cancelMode === "immediate",
				)
				.map((entry) => this.waitForEntryDoneOrCommitGuard(entry));
			if (pendingWaits.length > 0) {
				await Promise.allSettled(pendingWaits);
			} else {
				const hasMoreQueued = [...this.queues.values()].some(
					(q) => q.length > 0,
				);
				const hasMoreImmediate = [...this.active.values()].some(
					(entry) => entry.record.cancelMode === "immediate",
				);
				if (!hasMoreQueued && !hasMoreImmediate) {
					break;
				}
			}
		}
	}

	private waitForEntryDoneOrCommitGuard(entry: ActiveEntry): Promise<void> {
		if (
			this.active.get(entry.record.id) !== entry ||
			entry.record.cancelMode !== "immediate"
		) {
			return Promise.resolve();
		}
		return new Promise<void>((resolve) => {
			let settled = false;
			const finish = () => {
				if (settled) return;
				settled = true;
				entry.commitGuardWaiters.delete(finish);
				resolve();
			};
			entry.commitGuardWaiters.add(finish);
			void entry.done.then(finish, finish);
		});
	}

	private syncCommitGuardState(): void {
		const guarded = this.hasActiveCommitGuardedJob();
		const changed = guarded !== this.lastCommitGuarded;
		this.lastCommitGuarded = guarded;
		if (!guarded) {
			while (this.commitWaiters.length > 0) {
				this.commitWaiters.shift()?.();
			}
		}
		if (changed) {
			for (const listener of [...this.commitGuardListeners]) {
				listener(guarded);
			}
		}
	}

	private getActiveLockScopes(): Set<JobLockScope> {
		const scopes = new Set<JobLockScope>();
		for (const entry of this.active.values()) {
			if (entry.record.lockScope && entry.record.lockScope !== "none") {
				scopes.add(entry.record.lockScope);
			}
		}
		return scopes;
	}

	private pumpLane(lane: JobLane): void {
		const queue = this.queues.get(lane);
		const runningSet = this.runningByLane.get(lane);
		if (!queue || !runningSet) return;

		const cap = LANE_CONCURRENCY[lane];
		const activeScopes = this.getActiveLockScopes();

		let i = 0;
		while (runningSet.size < cap && i < queue.length) {
			const next = queue[i];
			if (!next) break;

			if (next.lockScope !== "none" && activeScopes.has(next.lockScope)) {
				if (next.record.status !== "waiting-for-lock") {
					next.record.status = "waiting-for-lock";
					this.persistStatus(next.record);
					this.bus.publishJobUpdated({ ...next.record });
				}
				i += 1;
				continue;
			}

			queue.splice(i, 1);
			if (next.lockScope !== "none") {
				activeScopes.add(next.lockScope);
			}
			this.startEntry(next);
		}
	}

	private startEntry(entry: QueuedEntry): void {
		const { record, run, onCancel } = entry;
		const runningSet = this.runningByLane.get(record.lane);
		if (!runningSet) return;

		const controller = new AbortController();
		const activeEntry: ActiveEntry = {
			record,
			controller,
			onCancel,
			logSeq: 0,
			cancelDeferred: false,
			done: Promise.resolve(),
			commitGuardWaiters: new Set(),
		};

		record.status = "running";
		record.startedAt = Date.now();
		this.persistStatus(record);
		this.active.set(record.id, activeEntry);
		runningSet.add(record.id);
		this.bus.publishJobUpdated({ ...record });

		const enterCommitGuarded = () => {
			record.cancelMode = "commit-guarded";
			if (record.status === "cancelling" || controller.signal.aborted) {
				activeEntry.cancelDeferred = true;
			}
			if (record.status === "cancelling") {
				record.status = "running";
			}
			this.persistStatus(record);
			this.bus.publishJobUpdated({ ...record });
			this.syncCommitGuardState();
			for (const notify of [...activeEntry.commitGuardWaiters]) {
				notify();
			}
		};

		let committedSucceeded = false;

		const isCancelled = () =>
			!committedSucceeded &&
			(record.status === "cancelling" ||
				(controller.signal.aborted && !activeEntry.cancelDeferred));

		const ctx: JobExecutionContext = {
			jobId: record.id,
			signal: controller.signal,
			isCancelled,
			setProgress: (pct) => {
				const clamped = Math.max(0, Math.min(100, Math.round(pct)));
				record.progressPct = clamped;
				this.db.updateJobProgress(record.id, clamped);
				this.bus.publishJobUpdated({ ...record });
			},
			setPhase: (phase, cancelMode) => {
				record.phase = phase;
				if (cancelMode === "commit-guarded") {
					enterCommitGuarded();
					return;
				}
				if (cancelMode) {
					record.cancelMode = cancelMode;
					if (activeEntry.cancelDeferred) {
						activeEntry.cancelDeferred = false;
						record.status = "cancelling";
						if (!controller.signal.aborted) {
							controller.abort();
						}
					}
				}
				this.persistStatus(record);
				this.bus.publishJobUpdated({ ...record });
				if (cancelMode) {
					this.syncCommitGuardState();
				}
			},
			deferCancel: () => {
				enterCommitGuarded();
			},
			markCommitted: () => {
				committedSucceeded = true;
				activeEntry.cancelDeferred = false;
				if (record.status === "cancelling") {
					record.status = "running";
					this.persistStatus(record);
					this.bus.publishJobUpdated({ ...record });
				}
			},
			log: (stream, line) => {
				this.appendLog(activeEntry, stream, line);
			},
		};

		activeEntry.done = run(ctx)
			.then(() => {
				if (isCancelled()) {
					record.status = "cancelled";
				} else {
					record.status = "succeeded";
					record.progressPct = 100;
				}
			})
			.catch((err: unknown) => {
				if (
					isCancelled() ||
					(err instanceof AppError && err.code === "Cancelled")
				) {
					record.status = "cancelled";
					return;
				}
				record.status = "failed";
				if (err instanceof AppError) {
					record.errorCode = err.code;
					record.errorMessage = err.message;
				} else if (err instanceof Error) {
					record.errorCode = "InternalError";
					record.errorMessage = err.message;
				} else {
					record.errorCode = "InternalError";
					record.errorMessage = String(err);
				}
			})
			.finally(() => {
				record.finishedAt = Date.now();
				this.active.delete(record.id);
				runningSet.delete(record.id);
				this.persistStatus(record);
				this.bus.publishJobUpdated({ ...record });
				if (record.lockScope && record.lockScope !== "none") {
					for (const lane of [
						"mutation",
						"probe",
						"scan",
						"telemetry",
					] as const) {
						this.pumpLane(lane);
					}
				} else {
					this.pumpLane(record.lane);
				}
				this.syncCommitGuardState();
			});
	}

	private appendLog(
		entry: ActiveEntry,
		stream: "stdout" | "stderr" | "meta",
		line: string,
	): void {
		if (entry.logSeq > MAX_LOG_LINES_PER_JOB) return;
		if (entry.logSeq === MAX_LOG_LINES_PER_JOB) {
			entry.logSeq = MAX_LOG_LINES_PER_JOB + 1;
			const logRow = this.db.appendJobLog({
				jobId: entry.record.id,
				seq: entry.logSeq,
				stream: "meta",
				line: "[logs truncated at 2,000 lines]",
				ts: Date.now(),
			});
			this.bus.publishJobLog(logRow);
			return;
		}
		entry.logSeq += 1;
		const logRow = this.db.appendJobLog({
			jobId: entry.record.id,
			seq: entry.logSeq,
			stream,
			line,
			ts: Date.now(),
		});
		this.bus.publishJobLog(logRow);
	}

	private persistStatus(job: JobRecord): void {
		this.db.updateJobState({
			id: job.id,
			status: job.status,
			cancelMode: job.cancelMode,
			progressPct: job.progressPct,
			phase: job.phase ?? null,
			errorCode: job.errorCode ?? null,
			errorMessage: job.errorMessage ?? null,
			startedAt: job.startedAt ?? null,
			finishedAt: job.finishedAt ?? null,
		});
	}
}
