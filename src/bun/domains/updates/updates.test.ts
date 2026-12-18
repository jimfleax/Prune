/**
 * @file updates.test.ts
 * @description Unit tests for package manager output parsers, canonical digest computation, and `UpdatesService` apply guards.
 * @architecture Colocated domain test suite exercising `parsers.ts` and `UpdatesService` with mocked `CommandRunner`, `statfs`, and helper transports.
 * @agent_note Use `UpdatesEnvironment` overrides for sysfs power and `statfs` checks instead of probing the host.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
	createSubprocessTransport,
	EngineEventBus,
	type HelperProcessHandle,
	type HelperTransport,
	type JobExecutionContext,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
} from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import {
	createTestSandbox,
	type TestSandbox,
} from "#bun/platform/test-shim.ts";
import { AppError } from "#shared/errors.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import {
	computeUpdatesDigest,
	parseAptSimulatedUpgrade,
	parseDnfCheckUpgrade,
	parsePacmanCheckUpdates,
} from "./parsers";
import { type UpdatesEnvironment, UpdatesService } from "./service";

const TEN_GB_STATFS = () => ({ bavail: 2_621_440, bsize: 4096 }); // 10 GiB
const ONE_GB_STATFS = () => ({ bavail: 262_144, bsize: 4096 }); // 1 GiB

function makeCaps(
	overrides: Partial<SystemCapabilities> = {},
): SystemCapabilities {
	return {
		distroId: "fedora",
		distroName: "Fedora",
		distroFamily: "fedora",
		packageManagers: ["dnf"],
		snapshotTools: ["snapper"],
		isImmutableOs: false,
		hasSystemd: true,
		hasPolkitAgent: true,
		hasHelperInstalled: true,
		helperPath: "/usr/lib/prune/prune-helper-session",
		hasFwupd: false,
		hasPkexec: true,
		hasJournalctl: true,
		hasSensors: false,
		mounts: [],
		excludedMounts: [],
		...overrides,
	};
}

function makeNoopRunner(overrides: Partial<CommandRunner> = {}): CommandRunner {
	return {
		hasBinary: () => false,
		async run() {
			return { exitCode: 1, stdout: "", stderr: "" };
		},
		async stream() {
			return { exitCode: 1, stdout: "", stderr: "" };
		},
		...overrides,
	};
}

function makePrivilegeSession(
	bus: EngineEventBus,
	transport?: HelperTransport,
): PrivilegeSessionManager {
	const priv = new PrivilegeSessionManager(bus, transport);
	priv.configure({
		helperInstalled: true,
		helperPath: "/usr/lib/prune/prune-helper-session",
		polkitAgentDetected: true,
		leaseTimeout: "after-task",
	});
	return priv;
}

describe("Updates parsers & UpdatesService", () => {
	let sandboxDir: string;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-updates-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1",
		);
		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
	});

	afterEach(() => {
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	function createService(
		opts: {
			caps?: SystemCapabilities;
			runner?: CommandRunner;
			transport?: HelperTransport;
			env?: UpdatesEnvironment;
		} = {},
	) {
		const priv = makePrivilegeSession(bus, opts.transport);
		const svc = new UpdatesService({
			supervisor,
			db,
			runner: opts.runner ?? makeNoopRunner(),
			privilegeSession: priv,
			getCapabilities: () => opts.caps ?? makeCaps(),
			env: {
				sysPowerPath: join(sandboxDir, "power_supply"),
				rebootRequiredPath: join(sandboxDir, "reboot-required"),
				statfs: TEN_GB_STATFS,
				...opts.env,
			},
		});
		return { svc, priv };
	}

	test("parses dnf/apt/pacman updates cleanly and computes deterministic SHA-256 previewDigest", () => {
		const dnf = parseDnfCheckUpgrade(
			[
				"Updating and loading repositories:",
				"kernel-core.x86_64 6.12.1-300.fc44 updates",
				"bash.x86_64 5.2.37-1.fc44 updates",
				"Obsoleting Packages",
				"oldpkg.x86_64 1.0 fedora",
			].join("\n"),
		);
		expect(dnf.length).toBe(2);
		expect(dnf[0]?.tags).toContain("kernel");
		expect(computeUpdatesDigest(dnf).length).toBe(64);

		const apt = parseAptSimulatedUpgrade(
			"Inst linux-image-6.8.0-45-generic (6.8.0-45.45 Ubuntu:24.04/noble-security [amd64])\n",
		);
		expect(apt[0]?.tags).toContain("security");
		expect(apt[0]?.tags).toContain("kernel");

		const pac = parsePacmanCheckUpdates("linux 6.11.1-1 -> 6.12.0-1\n");
		expect(pac[0]?.name).toBe("linux");
		expect(pac[0]?.tags).toContain("kernel");
	});

	test("parsePacmanCheckUpdates handles fallback lines without '->' matching helper digest parity", () => {
		const parsed = parsePacmanCheckUpdates(
			[
				"bash 5.2.032-1 -> 5.2.037-1",
				"linux",
				"vim 9.1.0",
				"==> ERROR: invalid warning line",
			].join("\n"),
		);

		expect(parsed.map((p) => p.name)).toEqual(["bash", "linux", "vim"]);
		expect(parsed[1]?.newVersion).toBe("");
		expect(parsed[2]?.newVersion).toBe("");

		const expectedDigest = createHash("sha256")
			.update(
				["pacman|bash|||5.2.037-1", "pacman|linux|||", "pacman|vim|||"].join(
					"\n",
				),
			)
			.digest("hex");
		expect(computeUpdatesDigest(parsed)).toBe(expectedDigest);
	});

	test("probeSummary populates real orphanCount and treats Charging at 15% as not low battery", async () => {
		const powerDir = join(sandboxDir, "power_supply");
		const batDir = join(powerDir, "BAT0");
		mkdirSync(batDir, { recursive: true });
		writeFileSync(join(batDir, "type"), "Battery\n");
		writeFileSync(join(batDir, "status"), "Charging\n");
		writeFileSync(join(batDir, "capacity"), "15\n");

		const runner = makeNoopRunner({
			hasBinary: (bin) => bin === "checkupdates",
			async run(argv) {
				if (argv[0] === "checkupdates") {
					return {
						exitCode: 0,
						stdout: "bash 5.2.032-1 -> 5.2.037-1\n",
						stderr: "",
					};
				}
				if (argv[0] === "pacman" && argv[1] === "-Qdtq") {
					return {
						exitCode: 0,
						stdout: "orphan-a\norphan-b\n",
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		});

		const { svc } = createService({
			caps: makeCaps({
				distroId: "arch",
				distroFamily: "arch",
				packageManagers: ["pacman"],
				snapshotTools: [],
			}),
			runner,
		});

		const chargingSummary = await svc.probeSummary();
		expect(chargingSummary.orphanCount).toBe(2);
		expect(chargingSummary.batteryLow).toBe(false);

		writeFileSync(join(batDir, "status"), "Discharging\n");
		const dischargingSummary = await svc.probeSummary();
		expect(dischargingSummary.batteryLow).toBe(true);
	});

	test("enforces policy parity between evaluateOneTapEligibility and startApply", () => {
		const baseSummary = {
			orphanCount: 0,
			lastCheckedAt: Date.now(),
			isOfflineFallback: false,
			rebootRequired: false,
			snapshotConfigured: true,
			batteryLow: false,
			inspector: {
				argv: [],
				accountingBasis: "repo-reported" as const,
				timestamp: 1,
			},
		};

		// 1. zypper / snap read-only policy parity
		{
			const { svc } = createService({
				caps: makeCaps({ packageManagers: ["zypper"], snapshotTools: [] }),
			});
			const elig = svc.evaluateOneTapEligibility(
				{
					...baseSummary,
					items: [
						{
							source: "zypper",
							name: "bash",
							currentVersion: "5.1",
							newVersion: "5.2",
							tags: [],
						},
					],
				},
				true,
			);
			expect(elig.native.eligible).toBe(false);
			expect(elig.native.skipReason).toContain("Read-only package manager");
			expect(() => svc.startApply({ source: "zypper" })).toThrow(AppError);
			try {
				svc.startApply({ source: "snap" });
				expect.unreachable();
			} catch (err) {
				expect(err).toBeInstanceOf(AppError);
				expect((err as AppError).code).toBe("ValidationError");
			}
		}

		// 2. isImmutableOs parity: native blocked, flatpak allowed
		{
			const { svc } = createService({
				caps: makeCaps({
					isImmutableOs: true,
					packageManagers: ["dnf", "flatpak"],
					snapshotTools: [],
				}),
			});
			const elig = svc.evaluateOneTapEligibility(
				{
					...baseSummary,
					items: [
						{
							source: "dnf",
							name: "bash",
							currentVersion: "5.1",
							newVersion: "5.2",
							tags: [],
						},
						{
							source: "flatpak",
							name: "org.gnome.Calculator",
							currentVersion: "installed",
							newVersion: "47.0",
							tags: [],
						},
					],
				},
				true,
			);
			expect(elig.native.eligible).toBe(false);
			expect(elig.native.skipReason).toContain("Read-only OS");
			expect(elig.flatpak.eligible).toBe(true);
			try {
				svc.startApply({ source: "dnf" });
				expect.unreachable();
			} catch (err) {
				expect(err).toBeInstanceOf(AppError);
				expect((err as AppError).code).toBe("ImmutableOs");
			}
		}

		// 3. LowSpace (< 5 GB) with snapshotsDefaultOn=true vs false parity
		{
			db.updateSettings({ snapshotsDefaultOn: true });
			const { svc } = createService({
				caps: makeCaps({
					packageManagers: ["dnf", "flatpak"],
					snapshotTools: ["snapper"],
				}),
				env: { statfs: ONE_GB_STATFS },
			});
			const summary = {
				...baseSummary,
				items: [
					{
						source: "dnf" as const,
						name: "bash",
						currentVersion: "5.1",
						newVersion: "5.2",
						tags: [],
					},
					{
						source: "flatpak" as const,
						name: "org.gnome.Calculator",
						currentVersion: "installed",
						newVersion: "47.0",
						tags: [],
					},
				],
			};
			const lowSpaceElig = svc.evaluateOneTapEligibility(summary, true);
			expect(lowSpaceElig.native.eligible).toBe(false);
			expect(lowSpaceElig.native.skipReason).toContain("Under 5 GB free");
			expect(lowSpaceElig.flatpak.eligible).toBe(true);
			try {
				svc.startApply({ source: "dnf" });
				expect.unreachable();
			} catch (err) {
				expect(err).toBeInstanceOf(AppError);
				expect((err as AppError).code).toBe("LowSpace");
			}

			db.updateSettings({ snapshotsDefaultOn: false });
			const noSnapElig = svc.evaluateOneTapEligibility(summary, true);
			expect(noSnapElig.native.eligible).toBe(true);
		}
	});

	test("runs compound snapshot_pre -> pkg_upgrade -> snapshot_post even when pkg_upgrade fails", async () => {
		const actions: string[] = [];
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 777 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "shutdown") return;
						actions.push(req.action);
						setTimeout(() => {
							if (req.action === "snapshot_create_pre") {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 41 },
								});
							} else if (req.action === "pkg_upgrade") {
								frameCb?.({
									type: "error",
									id: req.id,
									code: "CommandFailed",
									message: "Simulated commit failure",
								});
							} else if (req.action === "snapshot_create_post") {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 42 },
								});
							}
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const { svc } = createService({ transport });

		const job = svc.startApply({
			source: "dnf",
			createSnapshot: true,
			expectedCount: 2,
		});
		await Bun.sleep(100);

		expect(actions).toEqual([
			"snapshot_create_pre",
			"pkg_upgrade",
			"snapshot_create_post",
		]);
		expect(db.getJob(job.jobId)?.status).toBe("failed");
		const history = db.getActionHistory(5);
		expect(history[0]?.rollbackRef).toBe("41..42");
		expect(history[0]?.status).toBe("failed");
		expect(history[0]?.summary).toBe("Update (dnf) failed cleanly");
	});

	test("cancelling mid-pkg_upgrade aborts upgrade and still closes post-snapshot via allowAfterAbort", async () => {
		const actions: string[] = [];
		let postParams: Record<string, unknown> | undefined;
		let upgradeReqId: string | null = null;
		let frameCb: ((f: Record<string, unknown>) => void) | undefined;

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 778 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "shutdown") return;
						if (req.action === "cancel") {
							setTimeout(() => {
								frameCb?.({
									type: "error",
									id: req.target_id,
									code: "Cancelled",
									message: "Upgrade cancelled before commit",
								});
							}, 5);
							return;
						}
						actions.push(req.action);
						if (req.action === "snapshot_create_pre") {
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 51 },
								});
							}, 5);
						} else if (req.action === "pkg_upgrade") {
							upgradeReqId = req.id;
						} else if (req.action === "snapshot_create_post") {
							postParams = req.params;
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 52 },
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

		const { svc } = createService({ transport });
		const job = svc.startApply({
			source: "dnf",
			createSnapshot: true,
			expectedCount: 1,
		});

		for (let i = 0; i < 40 && !upgradeReqId; i++) {
			await Bun.sleep(5);
		}
		expect(upgradeReqId).not.toBeNull();

		await supervisor.cancelJob(job.jobId);
		await Bun.sleep(60);

		expect(actions).toEqual([
			"snapshot_create_pre",
			"pkg_upgrade",
			"snapshot_create_post",
		]);
		expect(postParams?.failed).toBe(true);
		expect(postParams?.pre_id).toBe(51);
		expect(db.getJob(job.jobId)?.status).toBe("cancelled");
		const history = db.getActionHistory(5);
		expect(history[0]?.rollbackRef).toBe("51..52");
		expect(history[0]?.status).toBe("cancelled");
		expect(history[0]?.summary).toBe("Update (dnf) cancelled");
	});

	test("defers cancel during commit-guarded pkg_upgrade and rejects subsequent cancelJob with CommitGuarded", async () => {
		let upgradeReqId: string | null = null;
		let frameCb: ((f: Record<string, unknown>) => void) | undefined;
		let postParams: Record<string, unknown> | undefined;

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 779 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "shutdown") return;
						if (req.action === "cancel" && req.target_id) {
							setTimeout(() => {
								frameCb?.({
									type: "cancel_deferred",
									id: req.target_id,
								});
							}, 5);
							return;
						}
						if (req.action === "snapshot_create_pre") {
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 61 },
								});
							}, 5);
						} else if (req.action === "pkg_upgrade") {
							upgradeReqId = req.id;
							setTimeout(() => {
								frameCb?.({
									type: "phase",
									id: req.id,
									phase: "committing",
									cancel_mode: "commit-guarded",
								});
							}, 5);
						} else if (req.action === "snapshot_create_post") {
							postParams = req.params;
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 62 },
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

		const { svc } = createService({ transport });
		const job = svc.startApply({
			source: "dnf",
			createSnapshot: true,
			expectedCount: 1,
		});

		for (
			let i = 0;
			i < 40 && db.getJob(job.jobId)?.cancelMode !== "commit-guarded";
			i++
		) {
			await Bun.sleep(5);
		}
		expect(db.getJob(job.jobId)?.cancelMode).toBe("commit-guarded");

		await expect(supervisor.cancelJob(job.jobId)).rejects.toMatchObject({
			code: "CommitGuarded",
		});

		expect(upgradeReqId).not.toBeNull();
		frameCb?.({
			type: "result",
			id: upgradeReqId,
			ok: true,
			data: { exitCode: 0 },
		});
		await Bun.sleep(60);

		expect(postParams?.failed).toBe(false);
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		expect(db.getActionHistory(5)[0]?.rollbackRef).toBe("61..62");
	});

	test("reverts cancelling to running when helper emits cancel_deferred during pkg_upgrade", async () => {
		let upgradeReqId: string | null = null;
		let frameCb: ((f: Record<string, unknown>) => void) | undefined;

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 781 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "shutdown") return;
						if (req.action === "cancel" && req.target_id) {
							setTimeout(() => {
								frameCb?.({
									type: "cancel_deferred",
									id: req.target_id,
								});
								setTimeout(() => {
									frameCb?.({
										type: "result",
										id: req.target_id,
										ok: true,
										data: { exitCode: 0 },
									});
								}, 10);
							}, 5);
							return;
						}
						if (req.action === "pkg_upgrade") {
							upgradeReqId = req.id;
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

		const { svc } = createService({
			caps: makeCaps({ snapshotTools: [] }),
			transport,
		});
		const job = svc.startApply({
			source: "dnf",
			createSnapshot: false,
			expectedCount: 1,
		});

		for (let i = 0; i < 40 && !upgradeReqId; i++) {
			await Bun.sleep(5);
		}
		expect(upgradeReqId).not.toBeNull();

		const cancelling = await supervisor.cancelJob(job.jobId);
		expect(cancelling.status).toBe("cancelling");

		await Bun.sleep(80);
		expect(db.getJob(job.jobId)?.cancelMode).toBe("commit-guarded");
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
	});

	test("completes deferred-cancel pkg_upgrade as succeeded when pkg_upgrade emits verifying/immediate and snapshot_create_post emits preparing/immediate", async () => {
		let upgradeReqId: string | null = null;
		let frameCb: ((f: Record<string, unknown>) => void) | undefined;
		let postParams: Record<string, unknown> | undefined;
		let postPhaseEmitted = false;
		let pkgVerifyingImmediateEmitted = false;

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 782 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "shutdown") return;
						if (req.action === "cancel" && req.target_id) {
							setTimeout(() => {
								frameCb?.({
									type: "cancel_deferred",
									id: req.target_id,
								});
								setTimeout(() => {
									pkgVerifyingImmediateEmitted = true;
									frameCb?.({
										type: "phase",
										id: req.target_id,
										phase: "verifying",
										cancel_mode: "immediate",
									});
									frameCb?.({
										type: "result",
										id: req.target_id,
										ok: true,
										data: { exitCode: 0 },
									});
								}, 10);
							}, 5);
							return;
						}
						if (req.action === "snapshot_create_pre") {
							setTimeout(() => {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 63 },
								});
							}, 5);
						} else if (req.action === "pkg_upgrade") {
							upgradeReqId = req.id;
						} else if (req.action === "snapshot_create_post") {
							postParams = req.params;
							setTimeout(() => {
								postPhaseEmitted = true;
								frameCb?.({
									type: "phase",
									id: req.id,
									phase: "preparing",
									cancel_mode: "immediate",
								});
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 64 },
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

		const { svc } = createService({ transport });
		const job = svc.startApply({
			source: "dnf",
			createSnapshot: true,
			expectedCount: 1,
		});

		for (let i = 0; i < 40 && !upgradeReqId; i++) {
			await Bun.sleep(5);
		}
		expect(upgradeReqId).not.toBeNull();

		const cancelling = await supervisor.cancelJob(job.jobId);
		expect(cancelling.status).toBe("cancelling");

		await waitForJobTerminal(db, job.jobId);
		expect(pkgVerifyingImmediateEmitted).toBe(true);
		expect(postPhaseEmitted).toBe(true);
		expect(postParams?.failed).toBe(false);
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		const history = db.getActionHistory(5);
		expect(history[0]?.rollbackRef).toBe("63..64");
		expect(history[0]?.status).toBe("succeeded");
		expect(history[0]?.summary).toBe("Updated dnf packages");
	});

	test("omits pre_id from snapshot_create_post when snapshot_create_pre returns non-numeric snapshotId", async () => {
		let postParams: Record<string, unknown> | undefined;
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 780 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							params?: Record<string, unknown>;
						};
						if (req.action === "shutdown") return;
						setTimeout(() => {
							if (req.action === "snapshot_create_pre") {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: "not-a-number" },
								});
							} else if (req.action === "pkg_upgrade") {
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { exitCode: 0 },
								});
							} else if (req.action === "snapshot_create_post") {
								postParams = req.params;
								frameCb?.({
									type: "result",
									id: req.id,
									ok: true,
									data: { snapshotId: 72 },
								});
							}
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const { svc } = createService({ transport });
		const job = svc.startApply({
			source: "dnf",
			createSnapshot: true,
			expectedCount: 1,
		});
		await Bun.sleep(100);

		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		expect(postParams).toBeDefined();
		expect("pre_id" in (postParams ?? {})).toBe(false);
	});

	test("probeSummary throws Cancelled on pre-aborted signal without running commands or saving snapshot", async () => {
		let runCalls = 0;
		const runner = makeNoopRunner({
			hasBinary: () => true,
			async run() {
				runCalls++;
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		const { svc } = createService({ runner });
		const controller = new AbortController();
		controller.abort();

		await expect(
			svc.probeSummary(false, controller.signal),
		).rejects.toMatchObject({
			code: "Cancelled",
		});
		expect(runCalls).toBe(0);
		expect(svc.getCachedSummary()).toBeNull();
	});

	test("probeSummary throws Cancelled when probe returns cancelled=true or aborts during orphan probe, skipping offline fallback and snapshot save", async () => {
		const seedSummary = {
			items: [
				{
					source: "dnf" as const,
					name: "bash",
					currentVersion: "5.1",
					newVersion: "5.2",
					tags: [],
				},
			],
			orphanCount: 0,
			lastCheckedAt: 1000,
			isOfflineFallback: false,
			rebootRequired: false,
			snapshotConfigured: true,
			batteryLow: false,
			inspector: {
				argv: ["dnf", "check-upgrade", "-q"],
				accountingBasis: "repo-reported" as const,
				timestamp: 1000,
			},
		};
		db.saveScanSnapshot(
			"updates-summary",
			"system",
			seedSummary,
			0,
			1,
			0,
			1000,
		);

		const cancelledRunner = makeNoopRunner({
			hasBinary: () => true,
			async run() {
				return {
					exitCode: 130,
					stdout: "",
					stderr: "Aborted",
					cancelled: true,
				};
			},
		});
		const { svc: cancelledSvc } = createService({ runner: cancelledRunner });
		await expect(cancelledSvc.probeSummary()).rejects.toMatchObject({
			code: "Cancelled",
		});
		expect(cancelledSvc.getCachedSummary()?.lastCheckedAt).toBe(1000);

		const controller = new AbortController();
		const abortMidOrphanRunner = makeNoopRunner({
			hasBinary: () => true,
			async run(argv) {
				if (argv.includes("check-upgrade")) {
					return { exitCode: 0, stdout: "", stderr: "" };
				}
				if (argv.includes("autoremove")) {
					controller.abort();
					return {
						exitCode: 130,
						stdout: "",
						stderr: "Aborted",
						cancelled: true,
					};
				}
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		});
		const { svc: orphanAbortSvc } = createService({
			runner: abortMidOrphanRunner,
		});
		await expect(
			orphanAbortSvc.probeSummary(false, controller.signal),
		).rejects.toMatchObject({
			code: "Cancelled",
		});
		expect(orphanAbortSvc.getCachedSummary()?.lastCheckedAt).toBe(1000);
	});

	test("allowWithoutSnapshot skips snapshot under LowSpace while preserving ValidationError and ImmutableOs", async () => {
		const createMockTransport = (actions: string[]): HelperTransport => ({
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 901 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown") return;
						actions.push(req.action);
						setTimeout(() => {
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: { exitCode: 0 },
							});
						}, 5);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		});

		for (const createSnapshot of [true, undefined] as const) {
			const actions: string[] = [];
			const { svc } = createService({
				transport: createMockTransport(actions),
				env: { statfs: ONE_GB_STATFS },
			});
			const submitted = svc.startApply({
				source: "dnf",
				createSnapshot,
				allowWithoutSnapshot: true,
				expectedCount: 1,
			});
			const job = await waitForJobTerminal(db, submitted.jobId);
			expect(job.status).toBe("succeeded");
			expect(actions).toEqual(["pkg_upgrade"]);
			expect(db.getActionHistory(5)[0]?.rollbackRef ?? null).toBeNull();
		}

		// Direct applyWithPrivilegedSession path
		const directActions: string[] = [];
		const { svc: directSvc, priv: directPriv } = createService({
			transport: createMockTransport(directActions),
			env: { statfs: ONE_GB_STATFS },
		});
		db.insertJob({
			id: "direct-low-space",
			domain: "updates",
			kind: "pkg_upgrade",
			lane: "mutation",
			lockScope: "pkg-db",
			status: "running",
			cancelMode: "immediate",
			progressPct: 0,
			argvPreview: ["dnf", "upgrade"],
			createdAt: Date.now(),
			startedAt: Date.now(),
		});
		const directCtx: JobExecutionContext = {
			jobId: "direct-low-space",
			signal: new AbortController().signal,
			log: () => {},
			setProgress: () => {},
			setPhase: () => {},
			deferCancel: () => {},
		};
		const directResult = await directPriv.runJobTask(
			"session",
			directCtx,
			async (session) =>
				directSvc.applyWithPrivilegedSession(directCtx, session, {
					source: "dnf",
					createSnapshot: true,
					allowWithoutSnapshot: true,
					expectedCount: 1,
				}),
		);
		expect(directActions).toEqual(["pkg_upgrade"]);
		expect(directResult.preSnapshotId).toBeUndefined();
		expect(directResult.postSnapshotId).toBeUndefined();
		expect(db.getActionHistory(5)[0]?.rollbackRef ?? null).toBeNull();

		// allowWithoutSnapshot: false still rejects with LowSpace
		const { svc: strictSvc } = createService({
			transport: createMockTransport([]),
			env: { statfs: ONE_GB_STATFS },
		});
		expect(() =>
			strictSvc.startApply({
				source: "dnf",
				createSnapshot: true,
				allowWithoutSnapshot: false,
				expectedCount: 1,
			}),
		).toThrow(expect.objectContaining({ code: "LowSpace" }));

		// ValidationError (zypper) and ImmutableOs still throw even with allowWithoutSnapshot: true
		const { svc: zypperSvc } = createService({
			caps: makeCaps({ packageManagers: ["zypper"] }),
			env: { statfs: ONE_GB_STATFS },
		});
		expect(() =>
			zypperSvc.startApply({
				source: "zypper",
				createSnapshot: true,
				allowWithoutSnapshot: true,
			}),
		).toThrow(expect.objectContaining({ code: "ValidationError" }));

		const { svc: immutableSvc } = createService({
			caps: makeCaps({ isImmutableOs: true }),
			env: { statfs: ONE_GB_STATFS },
		});
		expect(() =>
			immutableSvc.startApply({
				source: "dnf",
				createSnapshot: true,
				allowWithoutSnapshot: true,
			}),
		).toThrow(expect.objectContaining({ code: "ImmutableOs" }));
	});

	test("allowWithoutSnapshot falls back to pkg_upgrade when snapshot_create_pre fails non-fatally", async () => {
		const statfsVariants = [
			TEN_GB_STATFS,
			() => {
				throw new Error("statfs unavailable");
			},
		];

		for (const statfs of statfsVariants) {
			const actions: string[] = [];
			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let frameCb: ((f: Record<string, unknown>) => void) | undefined;
					setTimeout(() => {
						frameCb?.({
							type: "ready",
							protocol: 1,
							mode: "session",
							pid: 902,
						});
					}, 5);
					return {
						sendLine: (line) => {
							const req = JSON.parse(line) as { id: string; action: string };
							if (req.action === "shutdown") return;
							actions.push(req.action);
							setTimeout(() => {
								if (req.action === "snapshot_create_pre") {
									frameCb?.({
										type: "error",
										id: req.id,
										code: "CommandFailed",
										message: "snapper pre failed",
									});
								} else {
									frameCb?.({
										type: "result",
										id: req.id,
										ok: true,
										data: { exitCode: 0 },
									});
								}
							}, 5);
						},
						onFrame: (cb) => {
							frameCb = cb;
						},
						onExit: () => {},
						close: () => {},
					};
				},
			};

			const { svc } = createService({
				transport,
				env: { statfs },
			});
			const job = await waitForJobTerminal(
				db,
				svc.startApply({
					source: "dnf",
					createSnapshot: true,
					allowWithoutSnapshot: true,
					expectedCount: 1,
				}).jobId,
			);
			expect(job.status).toBe("succeeded");
			expect(actions).toEqual(["snapshot_create_pre", "pkg_upgrade"]);
			expect(db.getActionHistory(5)[0]?.rollbackRef ?? null).toBeNull();
		}
	});

	test("allowWithoutSnapshot rethrows fatal privilege/cancel errors and aborts from snapshot_create_pre", async () => {
		const fatalCodes = [
			"PolkitDenied",
			"AgentMissing",
			"HelperNotInstalled",
			"Cancelled",
		] as const;

		for (const code of fatalCodes) {
			const actions: string[] = [];
			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let frameCb: ((f: Record<string, unknown>) => void) | undefined;
					setTimeout(() => {
						frameCb?.({
							type: "ready",
							protocol: 1,
							mode: "session",
							pid: 903,
						});
					}, 5);
					return {
						sendLine: (line) => {
							const req = JSON.parse(line) as { id: string; action: string };
							if (req.action === "shutdown") return;
							actions.push(req.action);
							setTimeout(() => {
								frameCb?.({
									type: "error",
									id: req.id,
									code,
									message: `${code} during pre snapshot`,
								});
							}, 5);
						},
						onFrame: (cb) => {
							frameCb = cb;
						},
						onExit: () => {},
						close: () => {},
					};
				},
			};

			const { svc } = createService({
				transport,
				env: { statfs: TEN_GB_STATFS },
			});
			const job = await waitForJobTerminal(
				db,
				svc.startApply({
					source: "dnf",
					createSnapshot: true,
					allowWithoutSnapshot: true,
					expectedCount: 1,
				}).jobId,
			);
			expect(actions).toEqual(["snapshot_create_pre"]);
			expect(db.getActionHistory(5)).toEqual([]);
			if (code === "Cancelled") {
				expect(job.status).toBe("cancelled");
				expect(job.errorCode).toBeUndefined();
			} else {
				expect(job.status).toBe("failed");
				expect(job.errorCode).toBe(code);
			}
		}

		// Pre-ready exit 126 (PolkitDenied) and 127 (AgentMissing)
		for (const [exitCode, expectedCode] of [
			[126, "PolkitDenied"],
			[127, "AgentMissing"],
		] as const) {
			const actions: string[] = [];
			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					let exitCb: Parameters<HelperProcessHandle["onExit"]>[0] | undefined;
					setTimeout(() => {
						exitCb?.(exitCode, "");
					}, 5);
					return {
						sendLine: (line) => {
							const req = JSON.parse(line) as { action: string };
							actions.push(req.action);
						},
						onFrame: () => {},
						onExit: (cb) => {
							exitCb = cb;
						},
						close: () => {},
					};
				},
			};

			const { svc } = createService({
				transport,
				env: { statfs: TEN_GB_STATFS },
			});
			const job = await waitForJobTerminal(
				db,
				svc.startApply({
					source: "dnf",
					createSnapshot: true,
					allowWithoutSnapshot: true,
					expectedCount: 1,
				}).jobId,
			);
			expect(actions).toEqual([]);
			expect(db.getActionHistory(5)).toEqual([]);
			expect(job.status).toBe("failed");
			expect(job.errorCode).toBe(expectedCode);
		}

		// Mid-flight supervisor.cancelJob while snapshot_create_pre is pending -> CommandFailed must NOT fall back to pkg_upgrade
		const cancelActions: string[] = [];
		let preReqId: string | null = null;
		let cancelFrameCb: ((f: Record<string, unknown>) => void) | undefined;
		const cancelTransport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					cancelFrameCb?.({
						type: "ready",
						protocol: 1,
						mode: "session",
						pid: 904,
					});
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as { id: string; action: string };
						if (req.action === "shutdown" || req.action === "cancel") return;
						cancelActions.push(req.action);
						if (req.action === "snapshot_create_pre") {
							preReqId = req.id;
						}
					},
					onFrame: (cb) => {
						cancelFrameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};
		const { svc: cancelSvc } = createService({
			transport: cancelTransport,
			env: { statfs: TEN_GB_STATFS },
		});
		const cancelSubmit = cancelSvc.startApply({
			source: "dnf",
			createSnapshot: true,
			allowWithoutSnapshot: true,
			expectedCount: 1,
		});
		while (!preReqId) {
			await Bun.sleep(5);
		}
		await supervisor.cancelJob(cancelSubmit.jobId);
		cancelFrameCb?.({
			type: "error",
			id: preReqId,
			code: "CommandFailed",
			message: "snapshot aborted",
		});
		const cancelledJob = await waitForJobTerminal(db, cancelSubmit.jobId);
		expect(cancelActions).toEqual(["snapshot_create_pre"]);
		expect(cancelledJob.status).toBe("cancelled");
		expect(cancelledJob.errorCode).toBeUndefined();
		expect(db.getActionHistory(5)).toEqual([]);
	});
});

const HELPER_SESSION_SCRIPT = resolve(
	process.cwd(),
	"ops/helper/prune-helper-session",
);

async function waitForJobTerminal(
	db: PruneDatabase,
	jobId: string,
	timeoutMs = 5000,
) {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const job = db.getJob(jobId);
		if (
			job &&
			(job.status === "succeeded" ||
				job.status === "failed" ||
				job.status === "cancelled")
		) {
			return job;
		}
		await Bun.sleep(15);
	}
	throw new Error(`Timed out waiting for job ${jobId}`);
}

describe("Live Bun <-> prune_helper_core.py updates parity", () => {
	let sandbox: TestSandbox;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;

	beforeEach(() => {
		sandbox = createTestSandbox("updates-live");
		db = new PruneDatabase(sandbox.resolve("prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
	});

	afterEach(() => {
		db.close();
		sandbox.cleanup();
	});

	type ParityCase = {
		source: "dnf" | "apt" | "pacman" | "flatpak";
		caps: Partial<SystemCapabilities>;
		v1Fixture: string;
		v2DriftedFixture: string;
		installShims: (fixturePath: string, logPath: string) => void;
	};

	const PARITY_CASES: ParityCase[] = [
		{
			source: "dnf",
			caps: {
				distroId: "fedora",
				distroFamily: "fedora",
				packageManagers: ["dnf"],
				snapshotTools: [],
			},
			v1Fixture: [
				"Updating and loading repositories:",
				"bash.x86_64 5.2.37-1.fc44 updates",
				"vim-enhanced.x86_64 9.1.800-1.fc44 updates",
				"Obsoleting Packages",
				"oldpkg.x86_64 1.0 fedora",
			].join("\n"),
			v2DriftedFixture: [
				"Updating and loading repositories:",
				"bash.x86_64 5.2.38-1.fc44 updates",
				"vim-enhanced.x86_64 9.1.800-1.fc44 updates",
				"Obsoleting Packages",
				"oldpkg.x86_64 1.0 fedora",
			].join("\n"),
			installShims: (fixturePath, logPath) => {
				const script = [
					"#!/usr/bin/env python3",
					"import sys",
					"args = sys.argv[1:]",
					"if 'check-upgrade' in args:",
					`    with open(${JSON.stringify(fixturePath)}, encoding='utf-8') as f: sys.stdout.write(f.read())`,
					"    raise SystemExit(100)",
					"if 'needs-restarting' in args or 'autoremove' in args:",
					"    raise SystemExit(0)",
					"if 'upgrade' in args:",
					`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write(' '.join(args) + '\\n')`,
					"    raise SystemExit(0)",
					"raise SystemExit(1)",
				].join("\n");
				sandbox.writeShim("dnf", script);
				sandbox.writeShim("dnf5", script);
			},
		},
		{
			source: "apt",
			caps: {
				distroId: "ubuntu",
				distroFamily: "debian",
				packageManagers: ["apt"],
				snapshotTools: [],
			},
			v1Fixture: [
				"Inst bash [5.2.15-2] (5.2.21-2ubuntu4 Ubuntu:24.04/noble [amd64])",
				"Inst curl [8.5.0-2ubuntu10] (8.5.0-2ubuntu10.5 Ubuntu:24.04/noble-updates [amd64])",
			].join("\n"),
			v2DriftedFixture: [
				"Inst bash [5.2.15-2] (5.2.21-2ubuntu5 Ubuntu:24.04/noble [amd64])",
				"Inst curl [8.5.0-2ubuntu10] (8.5.0-2ubuntu10.5 Ubuntu:24.04/noble-updates [amd64])",
			].join("\n"),
			installShims: (fixturePath, logPath) => {
				sandbox.writeShim(
					"apt-get",
					[
						"#!/usr/bin/env python3",
						"import sys",
						"args = sys.argv[1:]",
						"if '-s' in args and 'upgrade' in args:",
						`    with open(${JSON.stringify(fixturePath)}, encoding='utf-8') as f: sys.stdout.write(f.read())`,
						"    raise SystemExit(0)",
						"if '-s' in args and 'autoremove' in args:",
						"    raise SystemExit(0)",
						"if 'upgrade' in args:",
						`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write(' '.join(args) + '\\n')`,
						"    raise SystemExit(0)",
						"raise SystemExit(1)",
					].join("\n"),
				);
			},
		},
		{
			source: "pacman",
			caps: {
				distroId: "arch",
				distroFamily: "arch",
				packageManagers: ["pacman"],
				snapshotTools: [],
			},
			v1Fixture: [
				"bash 5.2.032-1 -> 5.2.037-1",
				"vim 9.1.0700-1 -> 9.1.0800-1",
			].join("\n"),
			v2DriftedFixture: [
				"bash 5.2.032-1 -> 5.2.038-1",
				"vim 9.1.0700-1 -> 9.1.0800-1",
			].join("\n"),
			installShims: (fixturePath, logPath) => {
				sandbox.writeShim(
					"checkupdates",
					[
						"#!/usr/bin/env python3",
						"import sys",
						`with open(${JSON.stringify(fixturePath)}, encoding='utf-8') as f: sys.stdout.write(f.read())`,
					].join("\n"),
				);
				sandbox.writeShim(
					"pacman",
					[
						"#!/usr/bin/env python3",
						"import sys",
						"args = sys.argv[1:]",
						"if args == ['-Qdtq']:",
						"    raise SystemExit(1)",
						"if '-Syu' in args:",
						`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write(' '.join(args) + '\\n')`,
						"    raise SystemExit(0)",
						"raise SystemExit(1)",
					].join("\n"),
				);
			},
		},
		{
			source: "flatpak",
			caps: {
				packageManagers: ["flatpak"],
				snapshotTools: [],
			},
			v1Fixture: [
				"app/org.mozilla.firefox/x86_64/stable\t132.0.1",
				"app/org.gnome.Calculator/x86_64/stable\t47.0",
			].join("\n"),
			v2DriftedFixture: [
				"app/org.mozilla.firefox/x86_64/stable\t132.0.2",
				"app/org.gnome.Calculator/x86_64/stable\t47.0",
			].join("\n"),
			installShims: (fixturePath, logPath) => {
				sandbox.writeShim(
					"flatpak",
					[
						"#!/usr/bin/env python3",
						"import sys",
						"args = sys.argv[1:]",
						"if args and args[0] == 'remote-ls':",
						`    with open(${JSON.stringify(fixturePath)}, encoding='utf-8') as f: sys.stdout.write(f.read())`,
						"    raise SystemExit(0)",
						"if args and args[0] == 'uninstall':",
						"    raise SystemExit(0)",
						"if args and args[0] == 'update':",
						`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write(' '.join(args) + '\\n')`,
						"    raise SystemExit(0)",
						"raise SystemExit(1)",
					].join("\n"),
				);
			},
		},
	];

	for (const tc of PARITY_CASES) {
		test(`${tc.source}: digest matches live prune_helper_core.py and rejects 1-version PreviewDrifted`, async () => {
			const fixturePath = sandbox.writeFile(
				`fixtures/${tc.source}.txt`,
				`${tc.v1Fixture}\n`,
			);
			const logPath = sandbox.resolve(`invocations-${tc.source}.log`);
			tc.installShims(fixturePath, logPath);

			const transport = createSubprocessTransport(
				() => ["python3", "-u", HELPER_SESSION_SCRIPT],
				sandbox.helperEnv(),
			);
			const priv = makePrivilegeSession(bus, transport);
			const svc = new UpdatesService({
				supervisor,
				db,
				runner: sandbox.createRunner(),
				privilegeSession: priv,
				getCapabilities: () => makeCaps(tc.caps),
				env: {
					sysPowerPath: sandbox.resolve("power_supply"),
					rebootRequiredPath: sandbox.resolve("reboot-required"),
					statfs: TEN_GB_STATFS,
				},
			});

			const summary = await svc.probeSummary();
			const digest = summary.previewDigestBySource?.[tc.source];
			expect(summary.items).toHaveLength(2);
			expect(digest).toMatch(/^[a-f0-9]{64}$/);

			const okSubmit = svc.startApply({
				source: tc.source,
				createSnapshot: false,
				expectedCount: summary.items.length,
				previewDigest: digest,
			});
			const okJob = await waitForJobTerminal(db, okSubmit.jobId);
			expect(okJob.status).toBe("succeeded");
			expect(existsSync(logPath)).toBe(true);
			expect(readFileSync(logPath, "utf8").trim().length).toBeGreaterThan(0);

			// Mutate 1 package version with identical package count -> PreviewDrifted
			rmSync(logPath, { force: true });
			sandbox.writeFile(
				`fixtures/${tc.source}.txt`,
				`${tc.v2DriftedFixture}\n`,
			);

			const driftSubmit = svc.startApply({
				source: tc.source,
				createSnapshot: false,
				expectedCount: summary.items.length,
				previewDigest: digest,
			});
			const driftJob = await waitForJobTerminal(db, driftSubmit.jobId);
			expect(driftJob.status).toBe("failed");
			expect(driftJob.errorCode).toBe("PreviewDrifted");
			expect(existsSync(logPath)).toBe(false);
		});
	}
});
