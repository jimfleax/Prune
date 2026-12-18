import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { EngineEventBus, PruneDatabase } from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import {
	classifyDiskFreeSeverity,
	collectSystemdHealth,
	parseDiskStats,
	parseNetDev,
	parsePsiSome,
	readHwmonThermals,
} from "./probes";
import { TelemetryService } from "./service";
import type { TelemetryFs } from "./types";

describe("Telemetry probes & TelemetryService", () => {
	let sandboxDir: string;
	let db: PruneDatabase;
	let bus: EngineEventBus;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-telemetry-");
		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
	});

	afterEach(() => {
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("handles nullable PSI, hwmon crit/sanity bounds, physical disks, and disk threshold tiers", async () => {
		expect(parsePsiSome(null)).toBeNull();
		expect(parsePsiSome("some avg10=12.40 avg60=3.20 total=120\n")).toBe(12.4);

		// Multi-TB drive with 400 GB / 4 TB (10%) or 150 GB / 4 TB (<10% AND >20 GB) must NOT warn!
		const TB = 1024 * 1024 * 1024 * 1024;
		const GB = 1024 * 1024 * 1024;
		expect(classifyDiskFreeSeverity(150 * GB, 4 * TB)).toBe("ok");
		expect(classifyDiskFreeSeverity(15 * GB, 500 * GB)).toBe("warn");
		expect(classifyDiskFreeSeverity(4 * GB, 500 * GB)).toBe("critical");

		const disk = parseDiskStats(
			[
				"   7 0 loop0 100 0 800 0 0 0 0 0 0 0 0",
				" 259 0 nvme0n1 10 0 200 0 5 0 400 0 0 0 0",
				" 259 1 nvme0n1p1 10 0 200 0 5 0 400 0 0 0 0",
			].join("\n"),
		);
		expect(disk.readBytes).toBe(200 * 512);
		expect(disk.writeBytes).toBe(400 * 512);

		const net = parseNetDev(
			[
				"    lo: 1000 0 0 0 0 0 0 0 1000 0",
				"veth12: 2000 0 0 0 0 0 0 0 2000 0",
				"  wlan0: 5000 0 0 0 0 0 0 0 9000 0",
			].join("\n"),
		);
		expect(net.rxBytes).toBe(5000);
		expect(net.txBytes).toBe(9000);

		const fakeFs: TelemetryFs = {
			listDir: async (p) =>
				p === "/sys/class/hwmon"
					? ["hwmon0", "hwmon1"]
					: ["temp1_input", "temp1_crit"],
			readText: async (p) => {
				if (p.includes("hwmon0") && p.endsWith("temp1_input"))
					return "127000\n"; // unconnected SuperIO spike without matching crit
				if (p.includes("hwmon1") && p.endsWith("temp1_input")) return "68000\n";
				if (p.includes("hwmon1") && p.endsWith("temp1_crit")) return "82000\n";
				return null;
			},
		};
		const thermals = await readHwmonThermals(fakeFs);
		expect(thermals.tempMaxMc).toBe(68000);
		expect(thermals.tempLimitMc).toBe(82000);
	});

	test("treats active systemd bootup cleanly as bootState='booting'", async () => {
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				if (argv[0] === "systemctl")
					return { exitCode: 0, stdout: "[]", stderr: "" };
				if (argv[0] === "systemd-analyze") {
					return {
						exitCode: 1,
						stdout: "",
						stderr:
							"Bootup is not yet finished (org.freedesktop.systemd1.Manager.FinishTimestampMonotonic=0).",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		const health = await collectSystemdHealth(runner, true, false);
		expect(health.bootState).toBe("booting");
		expect(health.bootTimeMs).toBeNull();
	});

	test("parses terabyte journalctl disk usage and returns 0 on non-zero exit code", async () => {
		const createRunner = (journalResult: {
			exitCode: number;
			stdout: string;
			stderr: string;
		}): CommandRunner => ({
			hasBinary: () => true,
			async run(argv) {
				if (argv[0] === "systemctl") {
					return { exitCode: 0, stdout: "[]", stderr: "" };
				}
				if (argv[0] === "systemd-analyze") {
					return { exitCode: 1, stdout: "", stderr: "" };
				}
				if (argv[0] === "journalctl") {
					return journalResult;
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		});

		const tbHealth = await collectSystemdHealth(
			createRunner({
				exitCode: 0,
				stdout:
					"Archived and active journals take up 1.2T in the file system.\n",
				stderr: "",
			}),
			true,
			true,
		);
		expect(tbHealth.journalUsageBytes).toBe(Math.round(1.2 * 1024 ** 4));

		const failedHealth = await collectSystemdHealth(
			createRunner({
				exitCode: 1,
				stdout:
					"Archived and active journals take up 1.2T in the file system.\n",
				stderr: "Failed to query journal",
			}),
			true,
			true,
		);
		expect(failedHealth.journalUsageBytes).toBe(0);
	});

	test("samples telemetry via mock fs, persists nullable PSI, net/swap/fan columns, and delta process cpuPct", async () => {
		let tick = 0;
		const mockFs: TelemetryFs = {
			listDir: async (dir) => {
				if (dir === "/sys/class/hwmon") return ["hwmon0"];
				if (dir === "/sys/class/hwmon/hwmon0") {
					return ["name", "fan1_input", "fan1_label"];
				}
				if (dir === "/proc") return ["101"];
				return [];
			},
			readText: async (p) => {
				if (p === "/proc/stat") {
					tick += 1;
					return tick === 1
						? "cpu 100 0 100 800 0 0 0 0\ncpu0 50 0 50 400 0 0 0 0\n"
						: "cpu 200 0 150 900 0 0 0 0\ncpu0 100 0 75 450 0 0 0 0\n";
				}
				if (p === "/proc/loadavg") return "1.25 0.90 0.70 1/200 1234\n";
				if (p === "/proc/meminfo") {
					return "MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\nSwapTotal: 2000000 kB\nSwapFree: 1500000 kB\n";
				}
				if (p === "/proc/net/dev") {
					return tick <= 1
						? "wlan0: 1000 0 0 0 0 0 0 0 500 0 0 0 0 0 0 0\n"
						: "wlan0: 3000 0 0 0 0 0 0 0 1500 0 0 0 0 0 0 0\n";
				}
				if (p === "/sys/class/hwmon/hwmon0/name") return "thinkpad\n";
				if (p === "/sys/class/hwmon/hwmon0/fan1_input") return "2450\n";
				if (p === "/sys/class/hwmon/hwmon0/fan1_label") return "CPU Fan\n";
				if (p === "/proc/101/stat") {
					const afterComm = new Array(22).fill("0");
					afterComm[11] = tick <= 1 ? "10" : "60";
					afterComm[12] = "0";
					afterComm[19] = "9999";
					return `101 (prune-worker) R ${afterComm.join(" ")}`;
				}
				if (p === "/proc/101/statm") return "1000 500 0 0 0 0 0\n";
				if (p === "/proc/101/comm") return "prune-worker\n";
				return null; // CONFIG_PSI disabled -> null
			},
		};

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: [],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: false,
			hasPolkitAgent: false,
			hasHelperInstalled: false,
			hasFwupd: false,
			hasPkexec: false,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const svc = new TelemetryService({
			db,
			bus,
			runner: {
				hasBinary: () => false,
				async run() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
				async stream() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
			},
			getCapabilities: () => caps,
			fs: mockFs,
		});

		const first = await svc.sampleNow(true);
		svc.setCadence("active");
		await Bun.sleep(10);
		// Trigger second slow proc probe for jiffies delta CPU%.
		const second = await svc.sampleNow(true);
		expect(first.psiCpuSome).toBeNull();
		expect(second.cpuPct).toBeGreaterThan(0);
		expect(second.fanMaxRpm).toBe(2450);
		expect(second.fans?.[0]?.label).toBe("CPU Fan");
		expect(second.topProcesses[0]?.cpuPct).toBeGreaterThan(0);
		const hist = svc.getHistory("5m");
		expect(hist.length).toBeGreaterThanOrEqual(2);
		expect(hist.at(-1)?.swapTotalBytes).toBe(2000000 * 1024);
		expect(hist.at(-1)?.fanMaxRpm).toBe(2450);
	});

	test("caches systemd health within TTL, refreshes on expiry/clock regression, and bypasses snapshot cache on getLatestSnapshot(true)", async () => {
		let nowMs = 0;
		let failedUnits = ["a.service"];
		let systemctlCalls = 0;
		let shouldThrow = false;

		const mockFs: TelemetryFs = {
			listDir: async () => [],
			readText: async (p) => {
				if (p === "/proc/stat") return "cpu 100 0 100 800 0 0 0 0\n";
				if (p === "/proc/loadavg") return "0.10 0.10 0.10 1/100 100\n";
				if (p === "/proc/meminfo") {
					return "MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\n";
				}
				return null;
			},
		};

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: [],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: true,
			hasPolkitAgent: false,
			hasHelperInstalled: false,
			hasFwupd: false,
			hasPkexec: false,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				if (argv[0] === "systemctl") {
					systemctlCalls += 1;
					if (shouldThrow) {
						throw new Error("systemctl transient failure");
					}
					return {
						exitCode: 0,
						stdout: JSON.stringify(failedUnits.map((unit) => ({ unit }))),
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		const svc = new TelemetryService({
			db,
			bus,
			runner,
			getCapabilities: () => caps,
			fs: mockFs,
			now: () => nowMs,
			systemdRefreshMs: 60_000,
		});

		const s0 = await svc.sampleNow(false);
		expect(s0.failedUnits).toEqual(["a.service"]);
		expect(systemctlCalls).toBe(1);

		failedUnits = ["b.service"];
		nowMs = 30_000;
		const s30 = await svc.sampleNow(false);
		expect(s30.failedUnits).toEqual(["a.service"]);
		expect(systemctlCalls).toBe(1);

		nowMs = 60_000;
		const s60 = await svc.sampleNow(false);
		expect(s60.failedUnits).toEqual(["b.service"]);
		expect(systemctlCalls).toBe(2);

		// Clock regression (now < lastSystemdAt) triggers refresh.
		failedUnits = ["c.service"];
		nowMs = 50_000;
		const sRegress = await svc.sampleNow(false);
		expect(sRegress.failedUnits).toEqual(["c.service"]);
		expect(systemctlCalls).toBe(3);

		// getLatestSnapshot() returns cached snapshot without invoking runner.
		failedUnits = [];
		const cached = await svc.getLatestSnapshot();
		expect(cached.failedUnits).toEqual(["c.service"]);
		expect(systemctlCalls).toBe(3);

		// getLatestSnapshot(true) bypasses cache and refreshes systemd health.
		const refreshed = await svc.getLatestSnapshot(true);
		expect(refreshed.failedUnits).toEqual([]);
		expect(systemctlCalls).toBe(4);

		// Transient collectSystemdHealth error must not advance lastSystemdAt.
		nowMs = 120_000;
		shouldThrow = true;
		await expect(svc.getLatestSnapshot(true)).rejects.toThrow(
			"systemctl transient failure",
		);
		shouldThrow = false;
		failedUnits = ["recovered.service"];
		const afterError = await svc.sampleNow(false);
		expect(afterError.failedUnits).toEqual(["recovered.service"]);
		expect(systemctlCalls).toBe(6);

		// getHistory uses injected clock rather than Date.now().
		expect(svc.getHistory("5m").length).toBeGreaterThanOrEqual(1);
	});

	test("enforces single-flight loop across mid-flight setCadence transitions and handles hidden -> active", async () => {
		let nowMs = 1_000_000;
		let statReadsStarted = 0;
		const pendingStatResolvers: Array<(val: string) => void> = [];

		const mockFs: TelemetryFs = {
			listDir: async () => [],
			readText: async (p) => {
				if (p === "/proc/stat") {
					statReadsStarted += 1;
					return new Promise<string>((resolve) => {
						pendingStatResolvers.push(resolve);
					});
				}
				if (p === "/proc/loadavg") return "0.10 0.10 0.10 1/100 100\n";
				if (p === "/proc/meminfo") {
					return "MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\n";
				}
				return null;
			},
		};

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: [],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: false,
			hasPolkitAgent: false,
			hasHelperInstalled: false,
			hasFwupd: false,
			hasPkexec: false,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const origSetTimeout = globalThis.setTimeout;
		const origClearTimeout = globalThis.clearTimeout;
		const scheduledTimers: Array<{
			id: number;
			cb: () => void;
			delay: number;
			cleared: boolean;
		}> = [];
		let nextTimerId = 1;

		globalThis.setTimeout = ((cb: () => void, delay?: number) => {
			const entry = {
				id: nextTimerId++,
				cb,
				delay: delay ?? 0,
				cleared: false,
			};
			scheduledTimers.push(entry);
			return entry.id as unknown as ReturnType<typeof setTimeout>;
		}) as typeof setTimeout;

		globalThis.clearTimeout = ((id: ReturnType<typeof setTimeout>) => {
			const found = scheduledTimers.find(
				(t) => t.id === (id as unknown as number),
			);
			if (found) found.cleared = true;
		}) as typeof clearTimeout;

		try {
			const svc = new TelemetryService({
				db,
				bus,
				runner: {
					hasBinary: () => false,
					async run() {
						return { exitCode: 1, stdout: "", stderr: "" };
					},
					async stream() {
						return { exitCode: 1, stdout: "", stderr: "" };
					},
				},
				getCapabilities: () => caps,
				fs: mockFs,
				now: () => nowMs,
			});

			svc.start();
			await Promise.resolve();
			expect(statReadsStarted).toBe(1);

			// Rapid mid-flight cadence transitions must not spawn concurrent sampleNow() calls.
			svc.setCadence("active");
			svc.setCadence("hidden");
			svc.setCadence("active");
			expect(statReadsStarted).toBe(1);
			expect(scheduledTimers.length).toBe(0);

			// Resolve first in-flight read -> schedules active 2000ms timer.
			pendingStatResolvers.shift()?.("cpu 100 0 100 800 0 0 0 0\n");
			await Bun.sleep(0);
			await Bun.sleep(0);
			expect(scheduledTimers.length).toBe(1);
			expect(scheduledTimers[0]?.delay).toBe(2000);
			expect(scheduledTimers[0]?.cleared).toBe(false);

			// Fire timer -> starts second tick; switch to hidden mid-flight -> no reschedule.
			nowMs += 2000;
			const timer1 = scheduledTimers[0];
			if (!timer1) throw new Error("expected scheduled timer");
			timer1.cb();
			await Promise.resolve();
			expect(statReadsStarted).toBe(2);

			svc.setCadence("hidden");
			pendingStatResolvers.shift()?.("cpu 200 0 100 900 0 0 0 0\n");
			await Bun.sleep(0);
			await Bun.sleep(0);
			expect(scheduledTimers.length).toBe(1);

			// Invoking stale timer callback must be ignored by epoch guard.
			timer1.cb();
			await Promise.resolve();
			expect(statReadsStarted).toBe(2);

			// Resuming hidden -> active triggers immediate tick and schedules 2000ms timer.
			nowMs += 5000;
			svc.setCadence("active");
			await Promise.resolve();
			expect(statReadsStarted).toBe(3);

			// Switching active -> background while in flight schedules 10_000ms timer upon completion.
			svc.setCadence("background");
			pendingStatResolvers.shift()?.("cpu 300 0 100 1000 0 0 0 0\n");
			await Bun.sleep(0);
			await Bun.sleep(0);
			expect(scheduledTimers.length).toBe(2);
			expect(scheduledTimers[1]?.delay).toBe(10_000);

			svc.stop();
			expect(scheduledTimers[1]?.cleared).toBe(true);
		} finally {
			globalThis.setTimeout = origSetTimeout;
			globalThis.clearTimeout = origClearTimeout;
		}
	});

	test("getHistory passes injected virtual clock to queryTelemetrySamples so 5m window is not downsampled against Date.now()", async () => {
		let nowMs = 1_000_000_000; // 1970 virtual clock far from Date.now()
		const mockFs: TelemetryFs = {
			listDir: async () => [],
			readText: async (p) => {
				if (p === "/proc/stat") return "cpu 100 0 100 800 0 0 0 0\n";
				if (p === "/proc/loadavg") return "0.10 0.10 0.10 1/100 100\n";
				if (p === "/proc/meminfo") {
					return "MemTotal: 16000000 kB\nMemAvailable: 8000000 kB\n";
				}
				return null;
			},
		};
		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: [],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: false,
			hasPolkitAgent: false,
			hasHelperInstalled: false,
			hasFwupd: false,
			hasPkexec: false,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const svc = new TelemetryService({
			db,
			bus,
			runner: {
				hasBinary: () => false,
				async run() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
				async stream() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
			},
			getCapabilities: () => caps,
			fs: mockFs,
			now: () => nowMs,
		});

		for (let i = 0; i < 5; i++) {
			await svc.sampleNow(false);
			nowMs += 60_000;
		}

		// With virtual clock nowMs, 5m window has span 300s <= 2h and must return all 5 raw samples.
		const hist5m = svc.getHistory("5m");
		expect(hist5m.length).toBe(5);
	});

	test("docs/architecture/overview.md Telemetry bullet stays synced with telemetry probes", () => {
		const overviewPath = resolve(
			import.meta.dir,
			"../../../../docs/architecture/overview.md",
		);
		const overviewText = readFileSync(overviewPath, "utf8");
		const bulletMatch = overviewText.match(
			/^\d+\.\s+\*\*Telemetry\s+\(`telemetry`\)\*\*:.*$/m,
		);
		expect(bulletMatch).not.toBeNull();
		const telemetryBullet = bulletMatch?.[0] ?? "";

		const telemetryFiles = ["probes.ts", "service.ts", "index.ts"].map((file) =>
			readFileSync(resolve(import.meta.dir, file), "utf8"),
		);
		for (const source of telemetryFiles) {
			expect(source).not.toContain("statfsSync");
		}

		expect(telemetryBullet).not.toContain("statfsSync");
		for (const token of [
			"/proc",
			"/sys",
			"systemctl --failed",
			"systemd-analyze",
			"journalctl --disk-usage",
		]) {
			expect(telemetryBullet).toContain(token);
		}
	});
});
