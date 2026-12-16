import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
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
		expect(db.getActionHistory(5)[0]?.rollbackRef).toBe("51..52");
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
});
