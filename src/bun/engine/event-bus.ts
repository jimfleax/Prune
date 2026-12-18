/**
 * @file event-bus.ts
 * @description Coalescing event bus (`EngineEventBus`) that batches high-frequency job logs and storage tree deltas before pushing to the webview.
 * @architecture Engine-layer pub/sub bridge in `src/bun/engine/` decoupling backend domains from `src/bun/index.ts` RPC push sinks.
 * @agent_note Call `flushNow()` on shutdown or test teardown to drain pending timers.
 */

import type { OneTapOptimizeReport } from "#shared/schemas/overview.ts";
import type { StorageTreeDeltaEvent } from "#shared/schemas/storage.ts";
import type {
	JobLogBatchEvent,
	JobLogEntry,
	JobRecord,
	PrivilegeStatusDto,
} from "#shared/schemas/system.ts";
import type { TelemetrySnapshot } from "#shared/schemas/telemetry.ts";

/** Sink interface implemented by the RPC layer to forward coalesced engine events to the webview. */
export interface EventBusSink {
	jobUpdated(job: JobRecord): void;
	jobLogBatch(batch: JobLogBatchEvent): void;
	storageTreeDelta(delta: StorageTreeDeltaEvent): void;
	telemetryTick(snapshot: TelemetrySnapshot): void;
	privilegeStateChanged(status: PrivilegeStatusDto): void;
	trashUpdated(payload: { pendingCount: number; totalBytes: number }): void;
	oneTapProgress(report: OneTapOptimizeReport): void;
}

const LOG_FLUSH_MS = 120;
const LOG_MAX_BATCH = 50;
const TREE_FLUSH_MS = 200;

/**
 * Coalesces high-frequency backend events so WebKitGTK IPC never stalls.
 */
export class EngineEventBus {
	private sink: EventBusSink | null = null;
	private pendingLogs = new Map<string, JobLogEntry[]>();
	private logTimer: ReturnType<typeof setTimeout> | undefined;
	private pendingTreeDeltas = new Map<string, StorageTreeDeltaEvent>();
	private treeTimer: ReturnType<typeof setTimeout> | undefined;

	attachSink(sink: EventBusSink | null): void {
		this.sink = sink;
	}

	publishJobUpdated(job: JobRecord): void {
		this.sink?.jobUpdated(job);
	}

	publishJobLog(entry: JobLogEntry): void {
		let list = this.pendingLogs.get(entry.jobId);
		if (!list) {
			list = [];
			this.pendingLogs.set(entry.jobId, list);
		}
		list.push(entry);

		if (list.length >= LOG_MAX_BATCH) {
			this.flushLogsForJob(entry.jobId);
			return;
		}
		if (!this.logTimer) {
			this.logTimer = setTimeout(() => {
				this.flushLogs();
			}, LOG_FLUSH_MS);
		}
	}

	publishStorageDelta(delta: StorageTreeDeltaEvent): void {
		if (delta.isFinal) {
			this.pendingTreeDeltas.delete(delta.jobId);
			this.sink?.storageTreeDelta(delta);
			return;
		}
		this.pendingTreeDeltas.set(delta.jobId, delta);
		if (!this.treeTimer) {
			this.treeTimer = setTimeout(() => {
				this.flushTreeDeltas();
			}, TREE_FLUSH_MS);
		}
	}

	publishTelemetry(snapshot: TelemetrySnapshot): void {
		this.sink?.telemetryTick(snapshot);
	}

	publishPrivilegeState(status: PrivilegeStatusDto): void {
		this.sink?.privilegeStateChanged(status);
	}

	publishTrashUpdated(pendingCount: number, totalBytes: number): void {
		this.sink?.trashUpdated({ pendingCount, totalBytes });
	}

	publishOneTapProgress(report: OneTapOptimizeReport): void {
		this.sink?.oneTapProgress(report);
	}

	flushAll(): void {
		this.flushLogs();
		this.flushTreeDeltas();
	}

	private flushLogsForJob(jobId: string): void {
		const entries = this.pendingLogs.get(jobId);
		if (!entries || entries.length === 0) return;
		this.pendingLogs.delete(jobId);
		this.sink?.jobLogBatch({ jobId, entries });
	}

	private flushLogs(): void {
		if (this.logTimer) {
			clearTimeout(this.logTimer);
			this.logTimer = undefined;
		}
		for (const jobId of [...this.pendingLogs.keys()]) {
			this.flushLogsForJob(jobId);
		}
	}

	private flushTreeDeltas(): void {
		if (this.treeTimer) {
			clearTimeout(this.treeTimer);
			this.treeTimer = undefined;
		}
		for (const delta of this.pendingTreeDeltas.values()) {
			this.sink?.storageTreeDelta(delta);
		}
		this.pendingTreeDeltas.clear();
	}
}
