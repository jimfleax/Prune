/**
 * @file firmware-drivers.test.ts
 * @description Unit tests for `FirmwareDriversService`, `fwupd` JSON parsing, PCI driver probing, and AC power checks.
 * @architecture Colocated domain test suite exercising `FirmwareDriversService` with mocked `CommandRunner`, fake sysfs trees, and stubbed privilege sessions.
 * @agent_note Keep sysfs fixtures inside temporary `/tmp` directories and pass `env` overrides rather than reading host `/sys`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	EngineEventBus,
	type HelperProcessHandle,
	type HelperTransport,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
} from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import {
	computeFirmwarePreviewDigest,
	createFirmwareDriversSlice,
	type FirmwareDriversEnvironment,
	FirmwareDriversService,
	parseFwupdUpdatesJson,
	probeAcPowerOnline,
	probePciDrivers,
} from "./index";

function createTestCaps(hasFwupd = true): SystemCapabilities {
	return {
		distroId: "fedora",
		distroName: "Fedora",
		distroFamily: "fedora",
		packageManagers: [],
		snapshotTools: [],
		isImmutableOs: false,
		hasSystemd: true,
		hasPolkitAgent: true,
		hasHelperInstalled: true,
		helperPath: "/usr/lib/prune/prune-helper-session",
		hasFwupd,
		hasPkexec: true,
		hasJournalctl: true,
		hasSensors: false,
		mounts: [],
		excludedMounts: [],
	};
}

function createNoopRunner(stdout = "", exitCode = 2): CommandRunner {
	return {
		hasBinary: () => true,
		async run() {
			return { exitCode, stdout, stderr: "" };
		},
		async stream() {
			return { exitCode: 1, stdout: "", stderr: "" };
		},
	};
}

function writePowerSupply(
	powerDir: string,
	mode: "ac" | "battery-discharging",
): void {
	if (mode === "ac") {
		mkdirSync(join(powerDir, "AC"), { recursive: true });
		writeFileSync(join(powerDir, "AC", "type"), "Mains\n");
		writeFileSync(join(powerDir, "AC", "online"), "1\n");
		return;
	}
	mkdirSync(join(powerDir, "BAT0"), { recursive: true });
	writeFileSync(join(powerDir, "BAT0", "type"), "Battery\n");
	writeFileSync(join(powerDir, "BAT0", "status"), "Discharging\n");
	writeFileSync(join(powerDir, "BAT0", "capacity"), "65\n");
}

function writeHardwareFixtures(baseDir: string): {
	pciDir: string;
	efiDir: string;
} {
	const pciDir = join(baseDir, "pci");
	mkdirSync(join(pciDir, "0000:01:00.0"), { recursive: true });
	writeFileSync(
		join(pciDir, "0000:01:00.0", "uevent"),
		"DRIVER=amdgpu\nPCI_CLASS=030000\nPCI_ID=1002:744C\n",
	);
	const efiDir = join(baseDir, "efivars");
	mkdirSync(efiDir, { recursive: true });
	writeFileSync(
		join(efiDir, "SecureBoot-8be4df61-93ca-11d2-aa0d-00e098032b8c"),
		Buffer.from([6, 0, 0, 0, 1]),
	);
	return { pciDir, efiDir };
}

describe("FirmwareDriversService & hardware probes", () => {
	let sandboxDir: string;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-fw-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
	});

	afterEach(() => {
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("parses PCI drivers, AC power status, and fwupdmgr JSON updates", () => {
		const pciRoot = join(sandboxDir, "pci");
		mkdirSync(join(pciRoot, "0000:01:00.0"), { recursive: true });
		writeFileSync(
			join(pciRoot, "0000:01:00.0", "uevent"),
			"DRIVER=amdgpu\nPCI_CLASS=030000\nPCI_ID=1002:744C\n",
		);
		const drivers = probePciDrivers(pciRoot);
		expect(drivers.length).toBe(1);
		expect(drivers[0]?.category).toBe("gpu");
		expect(drivers[0]?.kernelDriver).toBe("amdgpu");

		const powerDir = join(sandboxDir, "power");
		writePowerSupply(powerDir, "battery-discharging");
		expect(probeAcPowerOnline(powerDir)).toBe(false);

		const updates = parseFwupdUpdatesJson(
			JSON.stringify({
				Devices: [
					{
						DeviceId: "dev_nvme_0",
						Name: "NVMe SSD",
						Vendor: "Samsung",
						Version: "1.0",
						Releases: [
							{
								Version: "2.0",
								Summary: "Fix controller bug",
								Flags: ["needs-reboot"],
							},
						],
					},
				],
			}),
		);
		expect(updates.length).toBe(1);
		expect(updates[0]?.requiresReboot).toBe(true);
		expect(updates[0]?.newVersion).toBe("2.0");
	});

	test("executes scoped fwupd_update via fresh firmware session and records history", async () => {
		let spawnedScope = "";
		let capturedParams: Record<string, unknown> | undefined;
		const transport: HelperTransport = {
			async spawn(scope): Promise<HelperProcessHandle> {
				spawnedScope = scope;
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "firmware", pid: 888 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "fwupd_update") {
							capturedParams = req.params;
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 2, noOp: true },
								});
							}, 5);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const env: FirmwareDriversEnvironment = {
			sysPowerPath: powerDir,
			sysPciPath: join(sandboxDir, "missing-pci"),
			efiVarsDir: join(sandboxDir, "missing-efivars"),
		};

		const svc = createFirmwareDriversSlice({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env,
		});

		const job = svc.startApply(["dev_nvme_0"], {
			expectedVersions: { dev_nvme_0: "2.0" },
		});
		await Bun.sleep(60);
		expect(spawnedScope).toBe("firmware");
		expect(capturedParams?.device_ids).toEqual(["dev_nvme_0"]);
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		const history = db.getActionHistory();
		expect(history).toHaveLength(1);
		expect(history[0]?.jobId).toBe(job.jobId);
		expect(history[0]?.domain).toBe("firmware-drivers");
		expect(history[0]?.actionType).toBe("fwupd_update");
		expect(history[0]?.status).toBe("succeeded");
		expect(history[0]?.summary).toBe(
			"No firmware updates applied for 1 device(s) (no-op)",
		);
		const logs = db.getJobLogs(job.jobId);
		expect(
			logs.some(
				(l) => l.stream === "meta" && l.line.toLowerCase().includes("no-op"),
			),
		).toBe(true);
	});

	test("throws AcRequired when injected env.sysPowerPath reports battery discharging", () => {
		const powerDir = join(sandboxDir, "power-battery");
		writePowerSupply(powerDir, "battery-discharging");

		const priv = new PrivilegeSessionManager(bus);
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: { sysPowerPath: powerDir },
		});

		expect(() =>
			svc.startApply(["dev_nvme_0"], {
				expectedVersions: { dev_nvme_0: "2.0" },
			}),
		).toThrow(expect.objectContaining({ code: "AcRequired" }));
	});

	test("computes deterministic previewDigest in probeReportNow matching startApply digest", async () => {
		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const { pciDir, efiDir } = writeHardwareFixtures(sandboxDir);

		const fwupdPayload = (reverse: boolean) => {
			const devices = [
				{
					DeviceId: "dev_b",
					Name: "BIOS",
					Vendor: "VendorB",
					Version: "1.0",
					Releases: [{ Version: "1.5" }],
				},
				{
					DeviceId: "dev_a",
					Name: "NVMe",
					Vendor: "VendorA",
					Version: "2.0",
					Releases: [{ Version: "2.1" }],
				},
			];
			return JSON.stringify({
				Devices: reverse ? [...devices].reverse() : devices,
			});
		};

		let reverseOrder = false;
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run() {
				return {
					exitCode: 0,
					stdout: fwupdPayload(reverseOrder),
					stderr: "",
				};
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		let capturedDigest: unknown;
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "firmware", pid: 901 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "fwupd_update") {
							capturedDigest = req.params?.preview_digest;
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 0 },
								});
							}, 5);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner,
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: {
				sysPowerPath: powerDir,
				sysPciPath: pciDir,
				efiVarsDir: efiDir,
			},
		});

		const report1 = await svc.probeReportNow();
		reverseOrder = true;
		const report2 = await svc.probeReportNow();

		expect(report1.acPowerOnline).toBe(true);
		expect(report1.secureBootEnabled).toBe(true);
		expect(report1.drivers).toHaveLength(1);
		expect(report1.previewDigest).toBeDefined();
		expect(report1.previewDigest).toHaveLength(64);
		expect(report1.previewDigest).toBe(report2.previewDigest);
		expect(report1.previewDigest).toBe(
			computeFirmwarePreviewDigest([
				{ deviceId: "dev_a", version: "2.1" },
				{ deviceId: "dev_b", version: "1.5" },
			]),
		);

		const job = svc.startApply(["dev_a", "dev_b"]);
		await Bun.sleep(60);
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		expect(capturedDigest).toBe(report1.previewDigest);
		const history = db.getActionHistory();
		expect(history).toHaveLength(1);
		expect(history[0]?.jobId).toBe(job.jobId);
		expect(history[0]?.domain).toBe("firmware-drivers");
		expect(history[0]?.actionType).toBe("fwupd_update");
		expect(history[0]?.status).toBe("succeeded");
		expect(history[0]?.summary).toBe(
			"Applied firmware update(s) for 2 device(s)",
		);
	});

	test("cancels startCheck and startApply cleanly via supervisor.cancelJob()", async () => {
		const cancelledTargets: string[] = [];
		const activeActions: string[] = [];
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "firmware", pid: 902 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "cancel" && req.target_id) {
							cancelledTargets.push(req.target_id);
							frameCb?.({
								type: "error",
								id: req.target_id,
								code: "Cancelled",
								message: "Command cancelled",
							});
							return;
						}
						if (
							req.action === "fwupd_refresh" ||
							req.action === "fwupd_update"
						) {
							activeActions.push(req.action);
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: {
				sysPowerPath: powerDir,
				sysPciPath: join(sandboxDir, "missing-pci"),
				efiVarsDir: join(sandboxDir, "missing-efivars"),
			},
		});

		const checkJob = svc.startCheck(true);
		await Bun.sleep(20);
		await supervisor.cancelJob(checkJob.jobId);
		await Bun.sleep(20);
		expect(db.getJob(checkJob.jobId)?.status).toBe("cancelled");
		expect(activeActions).toContain("fwupd_refresh");
		expect(cancelledTargets).toHaveLength(1);

		const applyJob = svc.startApply(["dev_nvme_0"], {
			expectedVersions: { dev_nvme_0: "2.0" },
		});
		await Bun.sleep(20);
		await supervisor.cancelJob(applyJob.jobId);
		await Bun.sleep(20);
		expect(db.getJob(applyJob.jobId)?.status).toBe("cancelled");
		expect(activeActions).toContain("fwupd_update");
		expect(cancelledTargets).toHaveLength(2);
		const history = db.getActionHistory();
		expect(history).toHaveLength(1);
		expect(history[0]?.jobId).toBe(applyJob.jobId);
		expect(history[0]?.domain).toBe("firmware-drivers");
		expect(history[0]?.actionType).toBe("fwupd_update");
		expect(history[0]?.status).toBe("cancelled");
	});

	test("records failed action_history when fwupd_update returns an error frame", async () => {
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "firmware", pid: 903 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
						};
						if (req.action === "fwupd_update") {
							setTimeout(() => {
								frameCb?.({
									type: "error",
									id: req.id,
									code: "CommandFailed",
									message: "fwupdmgr failed: checksum mismatch",
								});
							}, 5);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: {
				sysPowerPath: powerDir,
				sysPciPath: join(sandboxDir, "missing-pci"),
				efiVarsDir: join(sandboxDir, "missing-efivars"),
			},
		});

		const job = svc.startApply(["dev_nvme_0"], {
			expectedVersions: { dev_nvme_0: "2.0" },
		});
		await Bun.sleep(60);
		expect(db.getJob(job.jobId)?.status).toBe("failed");
		const history = db.getActionHistory();
		expect(history).toHaveLength(1);
		expect(history[0]?.jobId).toBe(job.jobId);
		expect(history[0]?.domain).toBe("firmware-drivers");
		expect(history[0]?.actionType).toBe("fwupd_update");
		expect(history[0]?.status).toBe("failed");
		expect(history[0]?.summary).toContain("Failed");
		expect(history[0]?.summary).toContain("checksum mismatch");
	});

	test("probeReportNow throws Cancelled on pre-aborted signal or cancelled fwupdmgr run without saving snapshot", async () => {
		let runCalls = 0;
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run() {
				runCalls++;
				return {
					exitCode: 130,
					stdout: "",
					stderr: "Aborted",
					cancelled: true,
				};
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};
		const priv = new PrivilegeSessionManager(bus);
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner,
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: {
				sysPowerPath: join(sandboxDir, "missing-power"),
				sysPciPath: join(sandboxDir, "missing-pci"),
				efiVarsDir: join(sandboxDir, "missing-efivars"),
			},
		});

		const controller = new AbortController();
		controller.abort();
		await expect(svc.probeReportNow(controller.signal)).rejects.toMatchObject({
			code: "Cancelled",
		});
		expect(runCalls).toBe(0);
		expect(svc.getCachedReport()).toBeNull();

		await expect(svc.probeReportNow()).rejects.toMatchObject({
			code: "Cancelled",
		});
		expect(runCalls).toBe(1);
		expect(svc.getCachedReport()).toBeNull();
	});

	test("startApply rejects empty or blank deviceIds with ValidationError", () => {
		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			getCapabilities: () => createTestCaps(true),
			env: { sysPowerPath: powerDir },
		});

		expect(() => svc.startApply([])).toThrow(
			expect.objectContaining({ code: "ValidationError" }),
		);
		expect(() =>
			svc.startApply(["   ", "\t"], { expectedVersions: { "": "1.0" } }),
		).toThrow(expect.objectContaining({ code: "ValidationError" }));
	});

	test("startApply rejects missing, blank, or non-string expectedVersions without throwing TypeError", () => {
		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			getCapabilities: () => createTestCaps(true),
			env: { sysPowerPath: powerDir },
		});

		expect(() => svc.startApply(["dev_nvme_0"])).toThrow(
			expect.objectContaining({
				code: "ValidationError",
				message: "Missing expected firmware version for device 'dev_nvme_0'",
			}),
		);

		expect(() =>
			svc.startApply(["dev_nvme_0"], {
				expectedVersions: {
					dev_nvme_0: 123 as unknown as string,
				},
			}),
		).toThrow(
			expect.objectContaining({
				code: "ValidationError",
				message: "Missing expected firmware version for device 'dev_nvme_0'",
			}),
		);

		expect(() =>
			svc.startApply(["dev_nvme_0"], {
				expectedVersions: {
					dev_nvme_0: "   ",
				},
			}),
		).toThrow(
			expect.objectContaining({
				code: "ValidationError",
				message: "Missing expected firmware version for device 'dev_nvme_0'",
			}),
		);
	});

	test("startApply trims/dedupes deviceIds and builds clean resolvedExpectedVersions with only uniqueDeviceIds keys", async () => {
		let capturedParams: Record<string, unknown> | undefined;
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "firmware", pid: 904 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "fwupd_update") {
							capturedParams = req.params;
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 0 },
								});
							}, 5);
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: { sysPowerPath: powerDir },
		});

		const job = svc.startApply([" dev_a ", "dev_b", "dev_a"], {
			expectedVersions: {
				dev_a: " 2.1 ",
				dev_b: "1.5",
				extra_device: "9.9",
			},
		});
		await Bun.sleep(60);

		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		expect(capturedParams?.device_ids).toEqual(["dev_a", "dev_b"]);
		expect(capturedParams?.expected_versions).toEqual({
			dev_a: "2.1",
			dev_b: "1.5",
		});
		expect(capturedParams?.preview_digest).toBe(
			computeFirmwarePreviewDigest([
				{ deviceId: "dev_a", version: "2.1" },
				{ deviceId: "dev_b", version: "1.5" },
			]),
		);
	});

	test("marks startApply committed after fwupd_update resolves despite deferred-cancel + shutdown race, while CommandFailed stays cancelled", async () => {
		let frameCb: ((f: Record<string, unknown>) => void) | undefined;
		let exitCb: ((code: number, stderr: string) => void) | undefined;
		let activeReqId: string | null = null;
		let resolveUpdateStarted!: () => void;
		const updateStarted = new Promise<void>((r) => {
			resolveUpdateStarted = r;
		});
		let resolveDeferred!: () => void;
		const deferredSent = new Promise<void>((r) => {
			resolveDeferred = r;
		});
		let resolveShutdownReceived!: () => void;
		const shutdownReceived = new Promise<void>((r) => {
			resolveShutdownReceived = r;
		});
		let mode: "commit-then-shutdown-race" | "command-failed-after-cancel" =
			"commit-then-shutdown-race";

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "firmware", pid: 904 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "fwupd_update") {
							activeReqId = req.id;
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolveUpdateStarted();
						} else if (req.action === "cancel" && req.target_id) {
							if (mode === "commit-then-shutdown-race") {
								frameCb?.({
									type: "cancel_deferred",
									id: req.target_id,
								});
								resolveDeferred();
							} else {
								frameCb?.({
									type: "error",
									id: req.target_id,
									code: "CommandFailed",
									message: "fwupdmgr aborted with error",
								});
							}
						} else if (req.action === "shutdown") {
							resolveShutdownReceived();
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: (cb) => {
						exitCb = cb;
					},
					close: () => {
						exitCb?.(0, "");
					},
				};
			},
		};

		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: { sysPowerPath: powerDir },
		});

		// 1. Commit-guarded deferred cancel + shutdown race -> job 'succeeded'
		const job1 = svc.startApply(["dev_a"], {
			expectedVersions: { dev_a: "2.1" },
		});
		await updateStarted;
		await supervisor.cancelJob(job1.jobId);
		await deferredSent;
		await Bun.sleep(10);
		expect(db.getJob(job1.jobId)?.status).toBe("running");
		expect(db.getJob(job1.jobId)?.cancelMode).toBe("commit-guarded");

		// Transition to verifying/immediate as update finishes, then emit result
		frameCb?.({
			type: "phase",
			id: activeReqId,
			phase: "verifying",
			cancel_mode: "immediate",
		});
		frameCb?.({
			type: "result",
			id: activeReqId,
			ok: true,
			data: { exitCode: 0 },
		});

		// Wait for helper shutdown to begin, then race cancelJob during shutdown
		await shutdownReceived;
		await supervisor.cancelJob(job1.jobId);
		exitCb?.(0, "");
		await Bun.sleep(40);

		expect(db.getJob(job1.jobId)?.status).toBe("succeeded");
		const h1 = db.getActionHistory().find((h) => h.jobId === job1.jobId);
		expect(h1?.status).toBe("succeeded");

		// 2. CommandFailed after cancel -> job 'cancelled' (markCommitted never called in catch)
		mode = "command-failed-after-cancel";
		const updateStarted2 = new Promise<void>((r) => {
			resolveUpdateStarted = r;
		});
		const job2 = svc.startApply(["dev_b"], {
			expectedVersions: { dev_b: "1.5" },
		});
		await updateStarted2;
		await supervisor.cancelJob(job2.jobId);
		exitCb?.(0, "");
		await Bun.sleep(40);

		expect(db.getJob(job2.jobId)?.status).toBe("cancelled");
		const h2 = db.getActionHistory().find((h) => h.jobId === job2.jobId);
		expect(h2?.status).toBe("cancelled");
	});

	test("startApply with cancel_deferred + CommandFailed (no verifying) sets both jobs.status and action_history.status to failed", async () => {
		let frameCb: ((frame: Record<string, unknown>) => void) | undefined;
		let exitCb: ((code: number, stderr: string) => void) | undefined;
		let activeReqId = "";
		let resolveStarted!: () => void;
		const started = new Promise<void>((r) => {
			resolveStarted = r;
		});

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameCb?.({
						type: "ready",
						protocol: 1,
						mode: "session",
						pid: 9301,
					});
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "shutdown") {
							exitCb?.(0, "");
							return;
						}
						if (req.action === "fwupd_update") {
							activeReqId = req.id;
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolveStarted();
						} else if (req.action === "cancel" && req.target_id) {
							frameCb?.({
								type: "cancel_deferred",
								id: req.target_id,
							});
							frameCb?.({
								type: "error",
								id: activeReqId,
								code: "CommandFailed",
								message: "flash failed mid-commit",
							});
						}
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: (cb) => {
						exitCb = cb;
					},
					close: () => {},
				};
			},
		};

		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner: createNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(true),
			env: {
				sysPowerPath: powerDir,
				sysPciPath: join(sandboxDir, "missing-pci"),
				efiVarsDir: join(sandboxDir, "missing-efivars"),
			},
		});

		const job = svc.startApply(["dev_deferred_fail"], {
			expectedVersions: { dev_deferred_fail: "2.0" },
		});
		await started;
		await supervisor.cancelJob(job.jobId);
		await Bun.sleep(50);

		expect(db.getJob(job.jobId)?.status).toBe("failed");
		const history = db.getActionHistory().find((h) => h.jobId === job.jobId);
		expect(history?.status).toBe("failed");
		expect(history?.summary).toContain("Failed firmware update");
	});

	test("probeReportNow uses /sys PCI uevent probes and only runs fwupdmgr get-updates --json when hasFwupd is true", async () => {
		const powerDir = join(sandboxDir, "power-ac");
		writePowerSupply(powerDir, "ac");
		const { pciDir, efiDir } = writeHardwareFixtures(sandboxDir);

		const runCalls: string[][] = [];
		const streamCalls: string[][] = [];
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				runCalls.push(argv);
				return {
					exitCode: 0,
					stdout: JSON.stringify({ Devices: [] }),
					stderr: "",
				};
			},
			async stream(argv) {
				streamCalls.push(argv);
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		let hasFwupd = true;
		const priv = new PrivilegeSessionManager(bus);
		const svc = new FirmwareDriversService({
			supervisor,
			db,
			runner,
			privilegeSession: priv,
			getCapabilities: () => createTestCaps(hasFwupd),
			env: {
				sysPowerPath: powerDir,
				sysPciPath: pciDir,
				efiVarsDir: efiDir,
			},
		});

		const reportWithFwupd = await svc.probeReportNow();
		expect(runCalls).toEqual([["fwupdmgr", "get-updates", "--json"]]);
		expect(streamCalls).toHaveLength(0);
		for (const argv of runCalls) {
			expect(["lspci", "lsmod", "modinfo"]).not.toContain(argv[0]);
		}
		expect(reportWithFwupd.drivers).toHaveLength(1);
		expect(reportWithFwupd.drivers[0]?.kernelDriver).toBe("amdgpu");
		expect(reportWithFwupd.inspector.paths).toEqual([pciDir, efiDir]);
		expect(reportWithFwupd.inspector.argv).toEqual([
			"fwupdmgr",
			"get-updates",
			"--json",
		]);
		expect(reportWithFwupd.lastRefreshedAt).not.toBeNull();

		runCalls.length = 0;
		streamCalls.length = 0;
		hasFwupd = false;

		const reportWithoutFwupd = await svc.probeReportNow();
		expect(runCalls).toHaveLength(0);
		expect(streamCalls).toHaveLength(0);
		expect(reportWithoutFwupd.drivers).toHaveLength(1);
		expect(reportWithoutFwupd.drivers[0]?.kernelDriver).toBe("amdgpu");
		expect(reportWithoutFwupd.inspector.paths).toEqual([pciDir, efiDir]);
		expect(reportWithoutFwupd.inspector.argv).toEqual([]);
		expect(reportWithoutFwupd.lastRefreshedAt).toBeNull();
	});
});
