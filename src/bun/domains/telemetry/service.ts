/**
 * @file service.ts
 * @description Runs adaptive-cadence telemetry sampling loops, persists snapshots, and emits live telemetry events.
 * @architecture Core service of the telemetry domain slice, coordinating `PruneDatabase`, `EngineEventBus`, and `probes.ts`.
 * @agent_note Cadence switches (`active`, `background`, `hidden`) abort in-flight samples via `loopEpoch` to prevent stale writes.
 */

import type { EngineEventBus, PruneDatabase } from "#bun/engine/index.ts";
import { type CommandRunner, throwIfAborted } from "#bun/platform/exec.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import type { TelemetrySnapshot } from "#shared/schemas/telemetry.ts";
import {
	collectSystemdHealth,
	computeCpuDelta,
	createNodeTelemetryFs,
	type ProcessJiffiesState,
	parseDiskStats,
	parseLoadAvg,
	parseMemInfo,
	parseNetDev,
	parseProcStat,
	parsePsiSome,
	readHwmonFans,
	readHwmonThermals,
	readTopProcesses,
} from "./probes";
import type {
	CpuTicksSample,
	SystemdHealthSummary,
	TelemetryFs,
} from "./types";

export type TelemetryCadence = "active" | "background" | "hidden";

/**
 * Manages periodic system telemetry collection, history queries, and cadence control.
 */
export class TelemetryService {
	private readonly db: PruneDatabase;
	private readonly bus: EngineEventBus;
	private readonly runner: CommandRunner;
	private readonly getCapabilities: () => SystemCapabilities;
	private readonly fs: TelemetryFs;
	private readonly now: () => number;
	private readonly systemdRefreshMs: number;

	private cadence: TelemetryCadence = "background";
	private timer: ReturnType<typeof setTimeout> | undefined;
	private running = false;
	private loopEpoch = 0;
	private runEpoch = 0;
	private tickInFlight = false;
	private activeLoopPromise: Promise<void> | null = null;
	private readonly inFlightSamples = new Set<{
		controller: AbortController;
		promise: Promise<TelemetrySnapshot>;
	}>();

	private prevCpu: CpuTicksSample | null = null;
	private procJiffiesState: ProcessJiffiesState = {
		prevTotalCpuJiffies: 0,
		prevProcJiffies: new Map(),
	};
	private prevDisk: {
		readBytes: number;
		writeBytes: number;
		ts: number;
	} | null = null;
	private prevNet: { rxBytes: number; txBytes: number; ts: number } | null =
		null;
	private lastProcs: TelemetrySnapshot["topProcesses"] = [];
	private lastProcsAt = 0;
	private lastSystemd: SystemdHealthSummary | null = null;
	private lastSystemdAt = 0;
	private lastSnapshot: TelemetrySnapshot | null = null;

	constructor(deps: {
		db: PruneDatabase;
		bus: EngineEventBus;
		runner: CommandRunner;
		getCapabilities: () => SystemCapabilities;
		fs?: TelemetryFs;
		now?: () => number;
		systemdRefreshMs?: number;
	}) {
		this.db = deps.db;
		this.bus = deps.bus;
		this.runner = deps.runner;
		this.getCapabilities = deps.getCapabilities;
		this.fs = deps.fs ?? createNodeTelemetryFs();
		this.now = deps.now ?? Date.now;
		this.systemdRefreshMs = deps.systemdRefreshMs ?? 60_000;
	}

	start(): void {
		if (this.running) return;
		this.running = true;
		if (this.activeLoopPromise) {
			const targetRunEpoch = this.runEpoch;
			void this.activeLoopPromise.then(() => {
				if (
					this.running &&
					!this.tickInFlight &&
					(this.cadence as TelemetryCadence) !== "hidden" &&
					this.runEpoch === targetRunEpoch
				) {
					this.clearTimer();
					void this.tickAndReschedule(++this.loopEpoch, this.runEpoch);
				}
			});
			return;
		}
		if (!this.tickInFlight && this.cadence !== "hidden") {
			this.clearTimer();
			void this.tickAndReschedule(++this.loopEpoch, this.runEpoch);
		}
	}

	stop(): Promise<void> {
		this.running = false;
		this.loopEpoch += 1;
		this.runEpoch += 1;
		this.clearTimer();
		for (const sample of this.inFlightSamples) {
			sample.controller.abort();
		}
		return Promise.allSettled([
			this.activeLoopPromise,
			...[...this.inFlightSamples].map((sample) => sample.promise),
		]).then(() => undefined);
	}

	setCadence(next: TelemetryCadence): void {
		if (this.cadence === next) return;
		this.cadence = next;
		if (!this.running) return;
		this.clearTimer();
		if (next === "hidden") {
			this.loopEpoch += 1;
			return;
		}
		if (this.tickInFlight || this.activeLoopPromise) return;
		void this.tickAndReschedule(++this.loopEpoch, this.runEpoch);
	}

	sampleNow(
		includeSlowProbes = false,
		signal?: AbortSignal,
	): Promise<TelemetrySnapshot> {
		const controller = new AbortController();
		const onAbort = () => controller.abort();
		if (signal) {
			if (signal.aborted) {
				controller.abort();
			} else {
				signal.addEventListener("abort", onAbort, { once: true });
			}
		}

		const sampleSignal = controller.signal;
		const promise = (async (): Promise<TelemetrySnapshot> => {
			throwIfAborted(sampleSignal);
			const now = this.now();
			const [
				statRaw,
				loadRaw,
				memRaw,
				psiCpuRaw,
				psiMemRaw,
				psiIoRaw,
				diskRaw,
				netRaw,
				thermals,
				fanMetrics,
			] = await Promise.all([
				this.fs.readText("/proc/stat", sampleSignal),
				this.fs.readText("/proc/loadavg", sampleSignal),
				this.fs.readText("/proc/meminfo", sampleSignal),
				this.fs.readText("/proc/pressure/cpu", sampleSignal),
				this.fs.readText("/proc/pressure/memory", sampleSignal),
				this.fs.readText("/proc/pressure/io", sampleSignal),
				this.fs.readText("/proc/diskstats", sampleSignal),
				this.fs.readText("/proc/net/dev", sampleSignal),
				readHwmonThermals(this.fs, sampleSignal),
				readHwmonFans(this.fs, sampleSignal),
			]);
			throwIfAborted(sampleSignal);

			const cpuSample = statRaw
				? parseProcStat(statRaw)
				: { total: 0, idle: 0, perCore: [] };
			const { cpuPct, perCorePct } = computeCpuDelta(this.prevCpu, cpuSample);

			const loadAvg = loadRaw
				? parseLoadAvg(loadRaw)
				: ([0, 0, 0] as [number, number, number]);
			const mem = memRaw
				? parseMemInfo(memRaw)
				: {
						memUsedBytes: 0,
						memAvailBytes: 0,
						memTotalBytes: 0,
						swapUsedBytes: 0,
						swapTotalBytes: 0,
					};

			const diskTotals = diskRaw
				? parseDiskStats(diskRaw)
				: { readBytes: 0, writeBytes: 0 };
			let diskReadBps = 0;
			let diskWriteBps = 0;
			if (this.prevDisk && now > this.prevDisk.ts) {
				const dt = (now - this.prevDisk.ts) / 1000;
				diskReadBps = Math.max(
					0,
					Math.round((diskTotals.readBytes - this.prevDisk.readBytes) / dt),
				);
				diskWriteBps = Math.max(
					0,
					Math.round((diskTotals.writeBytes - this.prevDisk.writeBytes) / dt),
				);
			}
			const nextPrevDisk = { ...diskTotals, ts: now };

			const netTotals = netRaw
				? parseNetDev(netRaw)
				: { rxBytes: 0, txBytes: 0 };
			let netRxBps = 0;
			let netTxBps = 0;
			if (this.prevNet && now > this.prevNet.ts) {
				const dt = (now - this.prevNet.ts) / 1000;
				netRxBps = Math.max(
					0,
					Math.round((netTotals.rxBytes - this.prevNet.rxBytes) / dt),
				);
				netTxBps = Math.max(
					0,
					Math.round((netTotals.txBytes - this.prevNet.txBytes) / dt),
				);
			}
			const nextPrevNet = { ...netTotals, ts: now };

			const stagedJiffiesState: ProcessJiffiesState = {
				...this.procJiffiesState,
			};
			let nextProcs = this.lastProcs;
			let nextProcsAt = this.lastProcsAt;
			if (
				includeSlowProbes ||
				(this.cadence === "active" && now - this.lastProcsAt >= 5000)
			) {
				nextProcs = await readTopProcesses(
					this.fs,
					mem.memTotalBytes,
					15,
					cpuSample.total,
					stagedJiffiesState,
					sampleSignal,
				);
				nextProcsAt = now;
			}

			let nextSystemd: SystemdHealthSummary;
			let nextSystemdAt = this.lastSystemdAt;
			if (
				includeSlowProbes ||
				!this.lastSystemd ||
				now < this.lastSystemdAt ||
				now - this.lastSystemdAt >= this.systemdRefreshMs
			) {
				const caps = this.getCapabilities();
				nextSystemd = await collectSystemdHealth(
					this.runner,
					caps.hasSystemd,
					caps.hasJournalctl,
					sampleSignal,
				);
				nextSystemdAt = now;
			} else {
				nextSystemd = this.lastSystemd;
			}

			throwIfAborted(sampleSignal);

			const snapshot: TelemetrySnapshot = {
				ts: now,
				cpuPct,
				perCorePct,
				loadAvg,
				memUsedBytes: mem.memUsedBytes,
				memAvailBytes: mem.memAvailBytes,
				memTotalBytes: mem.memTotalBytes,
				swapUsedBytes: mem.swapUsedBytes,
				swapTotalBytes: mem.swapTotalBytes,
				psiCpuSome: parsePsiSome(psiCpuRaw),
				psiMemSome: parsePsiSome(psiMemRaw),
				psiIoSome: parsePsiSome(psiIoRaw),
				diskReadBps,
				diskWriteBps,
				netRxBps,
				netTxBps,
				tempMaxMc: thermals.tempMaxMc,
				tempLimitMc: thermals.tempLimitMc,
				fans: fanMetrics.fans,
				fanMaxRpm: fanMetrics.fanMaxRpm,
				topProcesses: nextProcs,
				failedUnits: nextSystemd.failedUnits,
				bootTimeMs: nextSystemd.bootTimeMs,
				bootState: nextSystemd.bootState,
				slowUnits: nextSystemd.slowUnits,
				journalUsageBytes: nextSystemd.journalUsageBytes,
				inspector: {
					paths: [
						"/proc/stat",
						"/proc/meminfo",
						"/proc/pressure",
						"/sys/class/hwmon",
					],
					accountingBasis: "procfs",
					timestamp: now,
				},
			};

			this.prevCpu = cpuSample;
			this.prevDisk = nextPrevDisk;
			this.prevNet = nextPrevNet;
			this.procJiffiesState = stagedJiffiesState;
			this.lastProcs = nextProcs;
			this.lastProcsAt = nextProcsAt;
			this.lastSystemd = nextSystemd;
			this.lastSystemdAt = nextSystemdAt;
			this.lastSnapshot = snapshot;
			this.db.recordTelemetrySample(snapshot);
			this.bus.publishTelemetry(snapshot);
			return snapshot;
		})();

		const entry = { controller, promise };
		this.inFlightSamples.add(entry);
		return promise.finally(() => {
			signal?.removeEventListener("abort", onAbort);
			this.inFlightSamples.delete(entry);
		});
	}

	async getLatestSnapshot(
		refresh = false,
		signal?: AbortSignal,
	): Promise<TelemetrySnapshot> {
		throwIfAborted(signal);
		if (!refresh && this.lastSnapshot) return this.lastSnapshot;
		return this.sampleNow(true, signal);
	}

	getHistory(window: "5m" | "1h" | "24h" | "7d" | "30d"): TelemetrySnapshot[] {
		const now = this.now();
		const msMap = {
			"5m": 5 * 60 * 1000,
			"1h": 60 * 60 * 1000,
			"24h": 24 * 60 * 60 * 1000,
			"7d": 7 * 24 * 60 * 60 * 1000,
			"30d": 30 * 24 * 60 * 60 * 1000,
		};
		const resolution = window === "7d" || window === "30d" ? "5m" : "raw";
		return this.db.queryTelemetrySamples(
			resolution,
			now - msMap[window],
			1000,
			now,
		);
	}

	private clearTimer(): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
	}

	private tickAndReschedule(epoch: number, runEpoch: number): Promise<void> {
		if (
			epoch !== this.loopEpoch ||
			runEpoch !== this.runEpoch ||
			!this.running ||
			(this.cadence as TelemetryCadence) === "hidden" ||
			this.tickInFlight
		) {
			return Promise.resolve();
		}
		this.clearTimer();
		this.tickInFlight = true;
		let loopPromise!: Promise<void>;
		loopPromise = (async () => {
			try {
				await this.sampleNow(false);
			} catch {
				// Keep telemetry loop resilient on transient /proc read errors.
			} finally {
				this.tickInFlight = false;
				if (this.activeLoopPromise === loopPromise) {
					this.activeLoopPromise = null;
				}
			}
			if (
				!this.running ||
				(this.cadence as TelemetryCadence) === "hidden" ||
				runEpoch !== this.runEpoch
			) {
				return;
			}
			const timerEpoch = this.loopEpoch;
			const delay = this.cadence === "active" ? 2000 : 10_000;
			this.clearTimer();
			this.timer = setTimeout(() => {
				this.timer = undefined;
				void this.tickAndReschedule(timerEpoch, runEpoch);
			}, delay);
		})();
		this.activeLoopPromise = loopPromise;
		return loopPromise;
	}
}
