/**
 * @file cleaner.test.ts
 * @description Sandboxed unit tests for `CleanerService`, browser lock detection, TOCTOU checks, and cleanup execution.
 * @architecture Colocated domain test suite exercising `CleanerService` and `targets.ts` against temporary `/tmp` sandboxes and mocked `CommandRunner`s.
 * @agent_note Never point test fixtures at real user home directories; always use `mkdtempSync("/tmp/prune-sandbox-cleaner-")` or `createTestSandbox()`.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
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
	TrashService,
} from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import {
	createTestSandbox,
	type TestSandbox,
} from "#bun/platform/test-shim.ts";
import { AppError } from "#shared/errors.ts";
import type {
	SystemCapabilities,
	TrashItemDto,
} from "#shared/schemas/system.ts";
import {
	cleanDirectoryContentsUnprivileged,
	measureDirTree,
} from "./adapters/targets";
import { CleanerService, planSafeTargets } from "./index";
import type { CleanerEnvironment } from "./types";

function createMockRunner(): CommandRunner {
	return {
		hasBinary: () => false,
		async run() {
			return { exitCode: 1, stdout: "", stderr: "" };
		},
		async stream() {
			return { exitCode: 1, stdout: "", stderr: "" };
		},
	};
}

describe("CleanerService (sandboxed)", () => {
	let sandboxDir: string;
	let origXdgData: string | undefined;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;
	let trashService: TrashService;
	let env: CleanerEnvironment;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-cleaner-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		origXdgData = process.env.XDG_DATA_HOME;
		const homeDir = join(sandboxDir, "home");
		const xdgCacheHome = join(homeDir, ".cache");
		const xdgDataHome = join(homeDir, ".local", "share");
		process.env.XDG_DATA_HOME = xdgDataHome;

		mkdirSync(homeDir, { recursive: true });
		mkdirSync(xdgCacheHome, { recursive: true });
		mkdirSync(xdgDataHome, { recursive: true });

		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
		trashService = new TrashService(db, bus);

		env = {
			homeDir,
			xdgCacheHome,
			xdgDataHome,
			procRoot: join(sandboxDir, "proc"),
			coredumpDir: join(sandboxDir, "coredump"),
			nowMs: () => Date.now(),
		};
		mkdirSync(env.procRoot, { recursive: true });
		mkdirSync(env.coredumpDir, { recursive: true });
	});

	afterEach(() => {
		if (origXdgData === undefined) {
			delete process.env.XDG_DATA_HOME;
		} else {
			process.env.XDG_DATA_HOME = origXdgData;
		}
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("obeys ~/.config hard exclusion, skips locked browsers, checks TOCTOU lock, and enforces high-friction double confirm", async () => {
		// Create sensitive Chromium config cookies (MUST NEVER be touched) + cache dir + SingletonLock for Chrome
		const chromConfig = join(env.homeDir, ".config", "chromium", "Default");
		mkdirSync(chromConfig, { recursive: true });
		writeFileSync(join(chromConfig, "Cookies"), "keep-cookies");

		const chromCache = join(env.xdgCacheHome, "chromium");
		mkdirSync(chromCache, { recursive: true });
		writeFileSync(join(chromCache, "cache.bin"), "http-cache");

		// Simulate active Chrome via SingletonLock dangling symlink (Flatpak/Snap PID-safe)
		const chromeConfig = join(env.homeDir, ".config", "google-chrome");
		mkdirSync(chromeConfig, { recursive: true });
		symlinkSync("container-2", join(chromeConfig, "SingletonLock"));
		const chromeCache = join(env.xdgCacheHome, "google-chrome");
		mkdirSync(chromeCache, { recursive: true });
		writeFileSync(join(chromeCache, "cached.dat"), "chrome-cache");

		// Desktop XDG Trash fixture
		const xdgTrashFiles = join(env.xdgDataHome, "Trash", "files");
		mkdirSync(xdgTrashFiles, { recursive: true });
		writeFileSync(join(xdgTrashFiles, "old.txt"), "trash");

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: [],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: true,
			hasPolkitAgent: true,
			hasHelperInstalled: false,
			hasFwupd: false,
			hasPkexec: false,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const { items, previewHash } = await cleaner.runPreviewNow();
		const browserItem = items.find((i) => i.id === "browser_caches");
		expect(browserItem?.warningBadge).toContain("Google Chrome");
		expect(browserItem?.candidatePaths).toEqual([chromCache]);

		// High-friction rejected without confirmHighFriction
		expect(() =>
			cleaner.startApply(["xdg_trash"], { expectedHash: previewHash }),
		).toThrow();

		// TOCTOU: simulate Chromium launching AFTER preview but BEFORE apply!
		symlinkSync(
			"container-9",
			join(env.homeDir, ".config", "chromium", "SingletonLock"),
		);
		const applyRes = cleaner.startApply(["browser_caches"], {
			expectedHash: previewHash,
		});
		await Bun.sleep(40);
		expect(db.getJob(applyRes.jobId)?.status).toBe("succeeded");
		// Both Cookies AND newly-locked Chromium cache remain intact!
		expect(existsSync(join(chromConfig, "Cookies"))).toBe(true);
		expect(existsSync(join(chromCache, "cache.bin"))).toBe(true);
		expect(existsSync(join(chromeCache, "cached.dat"))).toBe(true);
	});

	test("uses max(mtime, ctime) for old Downloads staging and direct unprivileged clean for thumbnails", async () => {
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		writeFileSync(join(thumbDir, "t1.png"), "thumb");

		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const recentTarFile = join(downloadsDir, "extracted.txt");
		writeFileSync(recentTarFile, "new extract");
		// Simulate archive preserving old mtime (> 120d) while ctime is NOW (fresh extract!):
		// utimesSync updates atime/mtime, while ctime stays now, so max(mtime, ctime) stays recent!
		const oldSec = Math.floor((Date.now() - 120 * 24 * 60 * 60 * 1000) / 1000);
		utimesSync(recentTarFile, oldSec, oldSec);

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

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const { items, previewHash } = await cleaner.runPreviewNow();
		const dlItem = items.find((i) => i.id === "downloads_old");
		// Because ctime is today, recentTarFile must NOT be flagged as >90d old!
		expect(dlItem?.itemCount).toBe(0);

		const sub = cleaner.startApply(["thumbnails"], {
			expectedHash: previewHash,
		});
		await Bun.sleep(40);
		expect(db.getJob(sub.jobId)?.status).toBe("succeeded");
		expect(existsSync(join(thumbDir, "t1.png"))).toBe(false);
	});

	test("enforces fail-closed expectedHash and acquires Polkit BEFORE unprivileged deletes", async () => {
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		writeFileSync(join(thumbDir, "keep-me.png"), "thumb");

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: [],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: true,
			hasPolkitAgent: true,
			hasHelperInstalled: false,
			hasFwupd: false,
			hasPkexec: true,
			hasJournalctl: true,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const { previewHash } = await cleaner.runPreviewNow();

		// Empty or drifted hash must fail closed immediately with PreviewDrifted.
		expect(() => cleaner.startApply(["thumbnails"], {})).toThrow();

		// Mixed unprivileged + privileged batch: Polkit/helper failure happens FIRST, preserving thumbnails!
		const job = cleaner.startApply(["thumbnails", "journal_vacuum"], {
			expectedHash: previewHash,
		});
		await Bun.sleep(50);
		expect(db.getJob(job.jobId)?.status).toBe("failed");
		expect(db.getJob(job.jobId)?.errorCode).toBe("HelperNotInstalled");
		expect(existsSync(join(thumbDir, "keep-me.png"))).toBe(true);
	});

	test("startApply throws typed confirmLargeCrossFs meta synchronously for >1 GB cross-fs downloads", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const oldLargeFile = join(downloadsDir, "old-distro.iso");
		writeFileSync(oldLargeFile, "old-iso-payload");
		const oldLargeCanonical = realpathSync(oldLargeFile);
		const expectedBytes = 1_500_000_000;

		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 91 * 24 * 60 * 60 * 1000,
		};

		const crossFsTrash = new TrashService(db, bus, {
			lstat: (targetPath) => {
				const st = lstatSync(targetPath);
				if (targetPath === oldLargeCanonical) {
					return {
						dev: Number(st.dev) + 1,
						ino: Number(st.ino),
						mode: Number(st.mode),
						blocks: 0,
						size: expectedBytes,
						isSymbolicLink: () => false,
						isDirectory: () => false,
					};
				}
				return st;
			},
			availableBytes: () => 10_000_000_000,
		});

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

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: crossFsTrash,
			getCapabilities: () => caps,
			env: futureEnv,
		});

		const { previewHash } = await cleaner.runPreviewNow();

		let caught: unknown;
		try {
			cleaner.startApply(["downloads_old"], { expectedHash: previewHash });
		} catch (error) {
			caught = error;
		}

		expect(caught).toBeInstanceOf(AppError);
		const appErr = caught as AppError;
		expect(appErr.code).toBe("ValidationError");
		expect(appErr.details).toBeUndefined();
		expect(appErr.recoverable).toBe(true);
		expect(appErr.meta).toEqual({
			kind: "confirmLargeCrossFs",
			crossFsBytes: expectedBytes,
		});
		expect(db.listJobs()).toHaveLength(0);

		const submitted = cleaner.startApply(["downloads_old"], {
			expectedHash: previewHash,
			confirmLargeCrossFs: true,
		});
		await Bun.sleep(40);
		expect(db.getJob(submitted.jobId)?.status).toBe("succeeded");
	});

	test("scans sandboxed varCacheRoot and delegates journal/orphan probes to platform helpers", async () => {
		const dnfCache = join(sandboxDir, "var", "cache", "dnf");
		mkdirSync(dnfCache, { recursive: true });
		const rpmPath = join(dnfCache, "pkg.rpm");
		writeFileSync(rpmPath, "x".repeat(4096));
		const st = lstatSync(rpmPath);
		const expectedCacheBytes = Number(st.blocks) * 512 || Number(st.size);

		const sandboxEnv: CleanerEnvironment = {
			...env,
			varCacheRoot: join(sandboxDir, "var", "cache"),
		};

		const runner: CommandRunner = {
			hasBinary: (bin) => bin === "dnf",
			async run(argv) {
				if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
					return {
						exitCode: 0,
						stdout:
							"Archived and active journals take up 64.0M in the file system.\n",
						stderr: "",
					};
				}
				if (argv[0] === "dnf" && argv[1] === "autoremove") {
					return {
						exitCode: 0,
						stdout: [
							"Removing unused dependencies:",
							" orphan-alpha x86_64 1.0-1 fedora 120 k",
							" orphan-beta x86_64 2.0-1 fedora 80 k",
							"Transaction Summary",
						].join("\n"),
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: ["dnf"],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: true,
			hasPolkitAgent: true,
			hasHelperInstalled: false,
			hasFwupd: false,
			hasPkexec: false,
			hasJournalctl: true,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env: sandboxEnv,
		});

		const { items } = await cleaner.runPreviewNow();
		const pkgCache = items.find((i) => i.id === "pkg_cache_old");
		const journal = items.find((i) => i.id === "journal_vacuum");
		const orphans = items.find((i) => i.id === "pkg_orphans");

		expect(pkgCache?.estimatedBytes).toBe(expectedCacheBytes);
		expect(pkgCache?.defaultChecked).toBe(true);
		expect(journal?.estimatedBytes).toBe(64 * 1024 * 1024);
		expect(orphans?.expectedPackages).toEqual(["orphan-alpha", "orphan-beta"]);
	});

	test("persists preview snapshot across new CleanerService instance and plans safe targets", async () => {
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		writeFileSync(join(thumbDir, "persist.png"), "thumb-data");

		const dnfCache = join(sandboxDir, "var", "cache", "dnf");
		mkdirSync(dnfCache, { recursive: true });
		writeFileSync(join(dnfCache, "cached.rpm"), "rpm-data");

		const sandboxEnv: CleanerEnvironment = {
			...env,
			varCacheRoot: join(sandboxDir, "var", "cache"),
		};

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: ["dnf"],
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

		const cleaner1 = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env: sandboxEnv,
		});

		const first = await cleaner1.runPreviewNow();
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);

		const cleaner2 = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env: sandboxEnv,
		});

		expect(cleaner2.getLatestPreview()).toEqual(first);
		const planned = planSafeTargets(first.items, caps);
		expect(planned.unprivilegedIds).toEqual(["thumbnails"]);
		expect(planned.privilegedIds).toEqual(["pkg_cache_old"]);
		expect(cleaner2.getOneTapSafeTargets(first.items)).toEqual(planned);

		const job = cleaner2.startApply(["thumbnails"], {
			expectedHash: first.previewHash,
		});
		await Bun.sleep(40);
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		expect(existsSync(join(thumbDir, "persist.png"))).toBe(false);
	});

	test("cancels mid-journal_vacuum via runJobTask and stops before thumbnails delete", async () => {
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		const keepFile = join(thumbDir, "keep-on-cancel.png");
		writeFileSync(keepFile, "keep-thumb");

		const sentActions: string[] = [];
		let resolveStarted!: () => void;
		const journalStarted = new Promise<void>((r) => {
			resolveStarted = r;
		});

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 7001 });
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						sentActions.push(req.action);
						if (req.action === "shutdown") return;
						if (req.action === "journal_vacuum") {
							frameCb?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolveStarted();
						} else if (req.action === "cancel" && req.target_id) {
							frameCb?.({
								type: "error",
								id: req.target_id,
								code: "Cancelled",
								message: "Journal vacuum cancelled",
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

		const privMgr = new PrivilegeSessionManager(bus, transport);
		privMgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const runner: CommandRunner = {
			hasBinary: () => false,
			async run(argv) {
				if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
					return {
						exitCode: 0,
						stdout:
							"Archived and active journals take up 128.0M in the file system.\n",
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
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
			hasPolkitAgent: true,
			hasHelperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			hasFwupd: false,
			hasPkexec: true,
			hasJournalctl: true,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: privMgr,
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const { previewHash } = await cleaner.runPreviewNow();
		const job = cleaner.startApply(["thumbnails", "journal_vacuum"], {
			expectedHash: previewHash,
		});

		await Promise.race([
			journalStarted,
			Bun.sleep(500).then(() => {
				throw new Error("Timed out waiting for journal_vacuum start");
			}),
		]);
		await supervisor.cancelJob(job.jobId);
		await Bun.sleep(40);

		expect(sentActions).toContain("journal_vacuum");
		expect(sentActions).toContain("cancel");
		expect(db.getJob(job.jobId)?.status).toBe("cancelled");
		expect(existsSync(keepFile)).toBe(true);
	});

	test("defers cancel via ctx.deferCancel() when helper enters commit-guarded phase", async () => {
		const dnfCache = join(sandboxDir, "var", "cache", "dnf");
		mkdirSync(dnfCache, { recursive: true });
		writeFileSync(join(dnfCache, "pkg.rpm"), "x".repeat(4096));

		const sandboxEnv: CleanerEnvironment = {
			...env,
			varCacheRoot: join(sandboxDir, "var", "cache"),
		};

		let activeCleanId: string | null = null;
		let frameEmitter: ((f: Record<string, unknown>) => void) | undefined;
		let resolveStarted!: () => void;
		const cleanStarted = new Promise<void>((r) => {
			resolveStarted = r;
		});
		let resolveDeferred!: () => void;
		const deferredSent = new Promise<void>((r) => {
			resolveDeferred = r;
		});

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameEmitter?.({
						type: "ready",
						protocol: 1,
						mode: "session",
						pid: 7002,
					});
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "shutdown") return;
						if (req.action === "pkg_clean_cache") {
							activeCleanId = req.id;
							frameEmitter?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolveStarted();
						} else if (req.action === "cancel" && req.target_id) {
							frameEmitter?.({
								type: "cancel_deferred",
								id: req.target_id,
							});
							resolveDeferred();
						}
					},
					onFrame: (cb) => {
						frameEmitter = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const privMgr = new PrivilegeSessionManager(bus, transport);
		privMgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: ["dnf"],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: true,
			hasPolkitAgent: true,
			hasHelperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			hasFwupd: false,
			hasPkexec: true,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: privMgr,
			trashService,
			getCapabilities: () => caps,
			env: sandboxEnv,
		});

		const { previewHash } = await cleaner.runPreviewNow();
		const job = cleaner.startApply(["pkg_cache_old"], {
			expectedHash: previewHash,
		});

		await Promise.race([
			cleanStarted,
			Bun.sleep(500).then(() => {
				throw new Error("Timed out waiting for pkg_clean_cache start");
			}),
		]);
		await supervisor.cancelJob(job.jobId);

		await Promise.race([
			deferredSent,
			Bun.sleep(250).then(() => {
				throw new Error("Timed out waiting for cancel_deferred");
			}),
		]);
		await Bun.sleep(15);

		expect(db.getJob(job.jobId)?.status).toBe("running");
		expect(db.getJob(job.jobId)?.cancelMode).toBe("commit-guarded");
		await expect(supervisor.cancelJob(job.jobId)).rejects.toMatchObject({
			code: "CommitGuarded",
		});

		frameEmitter?.({
			type: "result",
			id: activeCleanId,
			ok: true,
			data: { exitCode: 0 },
		});
		await Bun.sleep(40);
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
	});

	test("deduplicates targetIds across startApply, applyTargets, applyPrivilegedTargetsWithSession, and applyUnprivilegedTargets", async () => {
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		const thumbFile = join(thumbDir, "dup-thumb.png");
		writeFileSync(thumbFile, "T".repeat(4096));
		const thumbSt = lstatSync(thumbFile);
		const expectedThumbBytes =
			Number(thumbSt.blocks) * 512 || Number(thumbSt.size);

		let journalVacuumCalls = 0;
		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				let frameCb: ((f: Record<string, unknown>) => void) | undefined;
				setTimeout(() => {
					frameCb?.({ type: "ready", protocol: 1, mode: "session", pid: 7101 });
				}, 2);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
						};
						if (req.action === "shutdown") return;
						if (req.action === "journal_vacuum") {
							journalVacuumCalls += 1;
						}
						setTimeout(() => {
							frameCb?.({
								type: "result",
								id: req.id,
								ok: true,
								data: { exitCode: 0 },
							});
						}, 2);
					},
					onFrame: (cb) => {
						frameCb = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const privMgr = new PrivilegeSessionManager(bus, transport);
		privMgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const runner: CommandRunner = {
			hasBinary: () => false,
			async run(argv) {
				if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
					return {
						exitCode: 0,
						stdout:
							"Archived and active journals take up 10.0M in the file system.\n",
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};
		const expectedJournalBytes = 10 * 1024 * 1024;

		const caps: SystemCapabilities = {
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
			hasFwupd: false,
			hasPkexec: true,
			hasJournalctl: true,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: privMgr,
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const preview = await cleaner.runPreviewNow();

		// 1. startApply dedupes targetIds, canonicalizes dedupeKey/argvPreview, and credits once.
		const startJobSub = cleaner.startApply(["thumbnails", "thumbnails"], {
			expectedHash: preview.previewHash,
		});
		const startJobDeduped = cleaner.startApply(["thumbnails"], {
			expectedHash: preview.previewHash,
		});
		expect(startJobDeduped.jobId).toBe(startJobSub.jobId);
		const startJob = await waitForCleanerJob(db, startJobSub.jobId);
		expect(startJob.status).toBe("succeeded");
		expect(startJob.argvPreview).toEqual(["prune-clean-apply", "thumbnails"]);
		expect(db.getActionHistory(10)[0]?.bytesDelta).toBe(expectedThumbBytes);
		expect(db.getActionHistory(10)[0]?.inspector.paths).toEqual(["thumbnails"]);

		// Re-seed thumbnails and re-run preview for direct seam checks.
		writeFileSync(thumbFile, "T".repeat(4096));
		const directPreview = await cleaner.runPreviewNow();

		// 2. applyPrivilegedTargetsWithSession & applyUnprivilegedTargets & applyTargets directly.
		let privRes:
			| Awaited<ReturnType<CleanerService["applyPrivilegedTargetsWithSession"]>>
			| undefined;
		let unprivRes:
			| ReturnType<CleanerService["applyUnprivilegedTargets"]>
			| undefined;
		let combinedRes:
			| Awaited<ReturnType<CleanerService["applyTargets"]>>
			| undefined;

		const directSub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:direct-dedupe",
			argvPreview: ["cleaner-test-direct-dedupe"],
			run: async (ctx) => {
				await privMgr.runJobTask("session", ctx, async (priv) => {
					privRes = await cleaner.applyPrivilegedTargetsWithSession(
						ctx,
						priv,
						["journal_vacuum", "journal_vacuum"],
						{ previewItems: directPreview.items },
					);
				});
				unprivRes = cleaner.applyUnprivilegedTargets(
					ctx,
					["thumbnails", "thumbnails"],
					{ previewItems: directPreview.items },
				);
				writeFileSync(thumbFile, "T".repeat(4096));
				combinedRes = await cleaner.applyTargets(
					ctx,
					["thumbnails", "journal_vacuum", "thumbnails", "journal_vacuum"],
					{ previewItems: directPreview.items },
				);
			},
		});
		const directJob = await waitForCleanerJob(db, directSub.jobId);
		expect(directJob.status).toBe("succeeded");

		expect(privRes).toEqual({
			applied: ["journal_vacuum"],
			freedBytes: expectedJournalBytes,
			errors: [],
		});
		expect(unprivRes).toEqual({
			applied: ["thumbnails"],
			freedBytes: expectedThumbBytes,
			stagedCount: 0,
		});
		expect(combinedRes).toEqual({
			applied: ["journal_vacuum", "thumbnails"],
			freedBytes: expectedJournalBytes + expectedThumbBytes,
			stagedCount: 0,
		});
		// 1 call from privRes + 1 call from combinedRes = 2 total (NOT 4).
		expect(journalVacuumCalls).toBe(2);
		expect(db.getActionHistory(10)[0]?.bytesDelta).toBe(
			expectedJournalBytes + expectedThumbBytes,
		);
	});

	test("browser_caches credits 0 on full TOCTOU skip and only cleaned bytes on partial TOCTOU skip", async () => {
		const chromConfig = join(env.homeDir, ".config", "chromium", "Default");
		mkdirSync(chromConfig, { recursive: true });
		const chromCache = join(env.xdgCacheHome, "chromium");
		mkdirSync(chromCache, { recursive: true });
		const chromFile = join(chromCache, "chrom.bin");
		writeFileSync(chromFile, "C".repeat(4096));

		const ffProfile = join(env.homeDir, ".mozilla", "firefox", "default");
		mkdirSync(ffProfile, { recursive: true });
		const ffCache = join(env.xdgCacheHome, "mozilla", "firefox");
		mkdirSync(ffCache, { recursive: true });
		const ffFile = join(ffCache, "ff.bin");
		writeFileSync(ffFile, "F".repeat(8192));
		const ffSt = lstatSync(ffFile);
		const expectedFfBytes = Number(ffSt.blocks) * 512 || Number(ffSt.size);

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

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const preview = await cleaner.runPreviewNow();

		// Full TOCTOU skip: lock both browsers after preview.
		const chromLock = join(env.homeDir, ".config", "chromium", "SingletonLock");
		symlinkSync("container-1", chromLock);
		const ffLock = join(ffProfile, ".parentlock");
		writeFileSync(ffLock, "");

		const fullSkipSub = cleaner.startApply(["browser_caches"], {
			expectedHash: preview.previewHash,
		});
		const fullSkipJob = await waitForCleanerJob(db, fullSkipSub.jobId);
		expect(fullSkipJob.status).toBe("succeeded");
		expect(existsSync(chromFile)).toBe(true);
		expect(existsSync(ffFile)).toBe(true);
		expect(db.getActionHistory(10)).toHaveLength(0);

		// Partial TOCTOU skip: unlock Firefox, keep Chromium locked.
		rmSync(ffLock, { force: true });
		let partialRes:
			| {
					applied: string[];
					freedBytes: number;
					stagedCount: number;
			  }
			| undefined;
		const partialSub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:browser-partial-skip",
			argvPreview: ["cleaner-test-browser-partial-skip"],
			run: async (ctx) => {
				partialRes = cleaner.applyUnprivilegedTargets(ctx, ["browser_caches"], {
					recordHistory: true,
					previewItems: preview.items,
				});
			},
		});
		const partialJob = await waitForCleanerJob(db, partialSub.jobId);
		expect(partialJob.status).toBe("succeeded");
		expect(existsSync(chromFile)).toBe(true);
		expect(existsSync(ffFile)).toBe(false);
		expect(partialRes).toEqual({
			applied: ["browser_caches"],
			freedBytes: expectedFfBytes,
			stagedCount: 0,
		});
		expect(db.getActionHistory(10)[0]?.bytesDelta).toBe(expectedFfBytes);
	});

	test("runPreviewNow rejects stale out-of-order and aborted probes from overwriting newer snapshot", async () => {
		let callIndex = 0;
		const makeDeferred = () => {
			let resolve!: () => void;
			const promise = new Promise<void>((r) => {
				resolve = r;
			});
			return { promise, resolve };
		};
		let onHoldStarted = makeDeferred();
		let onHoldRelease = makeDeferred();

		const runner: CommandRunner = {
			hasBinary: () => false,
			async run(argv) {
				if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
					callIndex += 1;
					if (callIndex === 1) {
						onHoldStarted.resolve();
						await onHoldRelease.promise;
						return {
							exitCode: 0,
							stdout:
								"Archived and active journals take up 10.0M in the file system.\n",
							stderr: "",
						};
					}
					return {
						exitCode: 0,
						stdout:
							"Archived and active journals take up 20.0M in the file system.\n",
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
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
			hasJournalctl: true,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const p1 = cleaner.runPreviewNow();
		await onHoldStarted.promise;
		const p2 = cleaner.runPreviewNow();

		const res2 = await p2;
		expect(
			res2.items.find((i) => i.id === "journal_vacuum")?.estimatedBytes,
		).toBe(20 * 1024 * 1024);

		onHoldRelease.resolve();
		await p1;

		// Singleton and DB snapshot must still reflect newer probe #2, not stale probe #1.
		expect(cleaner.getLatestPreview().previewHash).toBe(res2.previewHash);
		expect(
			cleaner.getLatestPreview().items.find((i) => i.id === "journal_vacuum")
				?.estimatedBytes,
		).toBe(20 * 1024 * 1024);

		const freshCleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});
		expect(freshCleaner.getLatestPreview().previewHash).toBe(res2.previewHash);

		// Aborted probe (pre-aborted and mid-flight) throws Cancelled and does not commit.
		const ac = new AbortController();
		ac.abort();
		await expect(cleaner.runPreviewNow(ac.signal)).rejects.toMatchObject({
			code: "Cancelled",
		});
		expect(cleaner.getLatestPreview().previewHash).toBe(res2.previewHash);

		callIndex = 0;
		onHoldStarted = makeDeferred();
		onHoldRelease = makeDeferred();
		const midAc = new AbortController();
		const midFlight = cleaner.runPreviewNow(midAc.signal);
		await onHoldStarted.promise;
		midAc.abort();
		onHoldRelease.resolve();
		await expect(midFlight).rejects.toMatchObject({
			code: "Cancelled",
		});
		expect(cleaner.getLatestPreview().previewHash).toBe(res2.previewHash);
	});

	test("invalidates in-memory preview, DB scan_snapshots, and stale in-flight previews after applyTargets", async () => {
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		writeFileSync(join(thumbDir, "inv.png"), "T".repeat(4096));

		let holdJournal = false;
		let resolveStarted!: () => void;
		const journalStarted = new Promise<void>((r) => {
			resolveStarted = r;
		});
		let resolveRelease!: () => void;
		const journalRelease = new Promise<void>((r) => {
			resolveRelease = r;
		});

		const runner: CommandRunner = {
			hasBinary: () => false,
			async run(argv) {
				if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
					if (holdJournal) {
						resolveStarted();
						await journalRelease;
					}
					return {
						exitCode: 0,
						stdout:
							"Archived and active journals take up 10.0M in the file system.\n",
						stderr: "",
					};
				}
				return { exitCode: 1, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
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
			hasJournalctl: true,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const preview = await cleaner.runPreviewNow();
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);

		// Failing before any target mutates preserves preview & DB snapshot.
		const failJob = cleaner.startApply(["thumbnails", "journal_vacuum"], {
			expectedHash: preview.previewHash,
		});
		const failRec = await waitForCleanerJob(db, failJob.jobId);
		expect(failRec.status).toBe("failed");
		expect(cleaner.getLatestPreview().previewHash).toBe(preview.previewHash);
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);

		// Start an in-flight preview BEFORE apply completes; it must not repopulate cache after invalidation.
		holdJournal = true;
		const stalePreviewPromise = cleaner.runPreviewNow();
		await journalStarted;

		const okJob = cleaner.startApply(["thumbnails"], {
			expectedHash: preview.previewHash,
		});
		const okRec = await waitForCleanerJob(db, okJob.jobId);
		expect(okRec.status).toBe("succeeded");

		expect(cleaner.getLatestPreview()).toEqual({ items: [], previewHash: "" });
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);

		resolveRelease();
		await stalePreviewPromise;
		expect(cleaner.getLatestPreview()).toEqual({ items: [], previewHash: "" });
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);

		// Fresh CleanerService instance must also see invalidated snapshot.
		const freshCleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});
		expect(freshCleaner.getLatestPreview()).toEqual({
			items: [],
			previewHash: "",
		});

		// Re-applying with invalidated hash fails closed with PreviewDrifted.
		expect(() =>
			cleaner.startApply(["thumbnails"], { expectedHash: preview.previewHash }),
		).toThrow();
	});

	test("excludes trash-delegated targets (downloads_old, prune_staging_trash) from cleanup_apply history while preserving return totals", async () => {
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		const thumbFile = join(thumbDir, "hist-thumb.png");
		writeFileSync(thumbFile, "T".repeat(4096));
		const thumbSt = lstatSync(thumbFile);
		const thumbBytes = Number(thumbSt.blocks) * 512 || Number(thumbSt.size);

		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const oldDlFile = join(downloadsDir, "old-archive.tar.gz");
		writeFileSync(oldDlFile, "D".repeat(8192));
		const dlSt = lstatSync(oldDlFile);
		const dlBytes = Number(dlSt.blocks) * 512 || Number(dlSt.size);

		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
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

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env: futureEnv,
		});

		// 1. Mixed thumbnails + downloads_old: return includes both, cleanup_apply history only records thumbnails with rollbackRef=null.
		const preview1 = await cleaner.runPreviewNow();
		let mixedRes:
			| Awaited<ReturnType<CleanerService["applyTargets"]>>
			| undefined;
		const mixedSub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:mixed-history",
			argvPreview: ["cleaner-test-mixed-history"],
			run: async (ctx) => {
				mixedRes = await cleaner.applyTargets(
					ctx,
					["thumbnails", "downloads_old"],
					{ previewItems: preview1.items },
				);
			},
		});
		expect((await waitForCleanerJob(db, mixedSub.jobId)).status).toBe(
			"succeeded",
		);
		expect(mixedRes).toEqual({
			applied: ["thumbnails", "downloads_old"],
			freedBytes: thumbBytes + dlBytes,
			stagedCount: 1,
		});

		const hist1 = db
			.getActionHistory(20)
			.filter((h) => h.jobId === mixedSub.jobId);
		const cleanupRows1 = hist1.filter((h) => h.actionType === "cleanup_apply");
		const stageRows1 = hist1.filter((h) => h.actionType === "trash_stage");
		expect(cleanupRows1).toHaveLength(1);
		expect(stageRows1).toHaveLength(1);
		expect(cleanupRows1[0]?.bytesDelta).toBe(thumbBytes);
		expect(cleanupRows1[0]?.inspector.paths).toEqual(["thumbnails"]);
		expect(cleanupRows1[0]?.rollbackRef).toBeNull();
		expect(stageRows1[0]?.bytesDelta).toBe(dlBytes);
		expect(stageRows1[0]?.rollbackRef).toMatch(/^tr_/);

		// 2. downloads_old alone: zero cleanup_apply rows, only trash_stage.
		const oldDl2 = join(downloadsDir, "old-only.iso");
		writeFileSync(oldDl2, "O".repeat(4096));
		const dl2St = lstatSync(oldDl2);
		const dl2Bytes = Number(dl2St.blocks) * 512 || Number(dl2St.size);
		const preview2 = await cleaner.runPreviewNow();
		const dlOnlySub = cleaner.startApply(["downloads_old"], {
			expectedHash: preview2.previewHash,
		});
		expect((await waitForCleanerJob(db, dlOnlySub.jobId)).status).toBe(
			"succeeded",
		);
		const hist2 = db
			.getActionHistory(20)
			.filter((h) => h.jobId === dlOnlySub.jobId);
		expect(hist2.filter((h) => h.actionType === "cleanup_apply")).toHaveLength(
			0,
		);
		expect(hist2.filter((h) => h.actionType === "trash_stage")).toHaveLength(1);
		expect(hist2[0]?.bytesDelta).toBe(dl2Bytes);

		// 3. prune_staging_trash alone: zero cleanup_apply rows, only trash_purge; empty purge omits target.
		const preview3 = await cleaner.runPreviewNow();
		let purgeRes:
			| Awaited<ReturnType<CleanerService["applyTargets"]>>
			| undefined;
		const purgeSub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:purge-history",
			argvPreview: ["cleaner-test-purge-history"],
			run: async (ctx) => {
				purgeRes = await cleaner.applyTargets(ctx, ["prune_staging_trash"], {
					previewItems: preview3.items,
				});
			},
		});
		expect((await waitForCleanerJob(db, purgeSub.jobId)).status).toBe(
			"succeeded",
		);
		expect(purgeRes).toEqual({
			applied: ["prune_staging_trash"],
			freedBytes: dlBytes + dl2Bytes,
			stagedCount: 0,
		});
		const hist3 = db
			.getActionHistory(20)
			.filter((h) => h.jobId === purgeSub.jobId);
		expect(hist3.filter((h) => h.actionType === "cleanup_apply")).toHaveLength(
			0,
		);
		expect(hist3.filter((h) => h.actionType === "trash_purge")).toHaveLength(1);

		// 4. Empty downloads_old / prune_staging_trash omits targets from applied.
		let emptyRes:
			| Awaited<ReturnType<CleanerService["applyTargets"]>>
			| undefined;
		const emptySub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:empty-trash-targets",
			argvPreview: ["cleaner-test-empty-trash-targets"],
			run: async (ctx) => {
				emptyRes = await cleaner.applyTargets(
					ctx,
					["downloads_old", "prune_staging_trash"],
					{ previewItems: preview3.items },
				);
			},
		});
		expect((await waitForCleanerJob(db, emptySub.jobId)).status).toBe(
			"succeeded",
		);
		expect(emptyRes).toEqual({
			applied: [],
			freedBytes: 0,
			stagedCount: 0,
		});
	});

	test("accounts live freed bytes, excludes hardlinks, preserves root/symlink targets, and skips empty dirs", async () => {
		// 1. Direct cleanDirectoryContentsUnprivileged invariants:
		const outsideDir = join(sandboxDir, "outside-secret");
		mkdirSync(outsideDir, { recursive: true });
		const outsideFile = join(outsideDir, "keep.txt");
		writeFileSync(outsideFile, "S".repeat(4096));

		// Root symlink is never followed.
		const rootLink = join(sandboxDir, "root-link");
		symlinkSync(outsideDir, rootLink);
		expect(cleanDirectoryContentsUnprivileged(rootLink)).toEqual({
			removedCount: 0,
			freedBytes: 0,
		});
		expect(existsSync(outsideFile)).toBe(true);

		// Nested subdirs + symlink child + ENOENT race right before unlinkSync.
		const scratchCache = join(sandboxDir, "scratch-cache");
		const nestedSub = join(scratchCache, "nested", "deep");
		mkdirSync(nestedSub, { recursive: true });
		const keepTarget = join(nestedSub, "a.bin");
		writeFileSync(keepTarget, "A".repeat(4096));
		const keepSt = lstatSync(keepTarget);
		const expectedKeepBytes =
			Number(keepSt.blocks) * 512 || Number(keepSt.size);
		symlinkSync(outsideDir, join(scratchCache, "z-escape-link"));

		const freedEvents: number[] = [];
		const cleanRes = cleanDirectoryContentsUnprivileged(scratchCache, {
			onEntryFreed: (bytes) => {
				freedEvents.push(bytes);
			},
		});
		expect(existsSync(scratchCache)).toBe(true);
		expect(existsSync(join(scratchCache, "nested"))).toBe(false);
		expect(existsSync(outsideFile)).toBe(true);
		expect(cleanRes.freedBytes).toBeGreaterThanOrEqual(expectedKeepBytes);
		expect(freedEvents).toHaveLength(2);

		// If unlinkSync hits ENOENT (file vanished after lstatSync), onEntryFreed must NOT fire.
		const raceDir = join(sandboxDir, "race-cache");
		mkdirSync(raceDir, { recursive: true });
		const raceFile = join(raceDir, "vanish.bin");
		writeFileSync(raceFile, "V".repeat(4096));
		const raceFreed: number[] = [];
		const raceRes = cleanDirectoryContentsUnprivileged(raceDir, {
			onRemoveEntry: (entryPath) => {
				rmSync(entryPath, { force: true });
			},
			onEntryFreed: (bytes) => {
				raceFreed.push(bytes);
			},
		});
		expect(raceRes).toEqual({ removedCount: 0, freedBytes: 0 });
		expect(raceFreed).toEqual([]);

		// 2. CleanerService live freed bytes (drift after preview) & hardlink-only dev_caches & empty skip.
		const thumbDir = join(env.xdgCacheHome, "thumbnails");
		mkdirSync(thumbDir, { recursive: true });
		const thumb1 = join(thumbDir, "t1.png");
		writeFileSync(thumb1, "T".repeat(4096));

		const bunCacheDir = join(env.homeDir, ".bun", "install", "cache");
		mkdirSync(bunCacheDir, { recursive: true });
		const projectHardlinkSource = join(sandboxDir, "active-project-pkg.tgz");
		writeFileSync(projectHardlinkSource, "H".repeat(8192));
		const cachedHardlink = join(bunCacheDir, "pkg.tgz");
		linkSync(projectHardlinkSource, cachedHardlink);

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

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const preview = await cleaner.runPreviewNow();
		expect(
			preview.items.find((i) => i.id === "dev_caches")?.estimatedBytes,
		).toBe(0);
		expect(
			preview.items.find((i) => i.id === "dev_caches")?.hardlinkExcludedBytes,
		).toBeGreaterThan(0);

		// Mutate thumbnails AFTER preview to verify live freed bytes instead of stale preview.estimatedBytes.
		const thumb2 = join(thumbDir, "t2-added.png");
		writeFileSync(thumb2, "N".repeat(8192));
		const t1St = lstatSync(thumb1);
		const t2St = lstatSync(thumb2);
		const liveThumbBytes =
			(Number(t1St.blocks) * 512 || Number(t1St.size)) +
			(Number(t2St.blocks) * 512 || Number(t2St.size));

		// Also create empty xdg_trash to verify removedCount === 0 is omitted.
		const xdgTrashFiles = join(env.xdgDataHome, "Trash", "files");
		mkdirSync(xdgTrashFiles, { recursive: true });
		const previewWithTrash = await cleaner.runPreviewNow();
		// Re-check liveThumbBytes after previewWithTrash? Add one more file AFTER previewWithTrash!
		const thumb3 = join(thumbDir, "t3-added.png");
		writeFileSync(thumb3, "X".repeat(4096));
		const t3St = lstatSync(thumb3);
		const totalLiveThumbBytes =
			liveThumbBytes + (Number(t3St.blocks) * 512 || Number(t3St.size));

		let applyRes:
			| Awaited<ReturnType<CleanerService["applyTargets"]>>
			| undefined;
		const sub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:live-accounting",
			argvPreview: ["cleaner-test-live-accounting"],
			run: async (ctx) => {
				applyRes = await cleaner.applyTargets(
					ctx,
					["thumbnails", "dev_caches", "xdg_trash"],
					{ previewItems: previewWithTrash.items },
				);
			},
		});
		expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
		expect(applyRes).toEqual({
			applied: ["thumbnails", "dev_caches"],
			freedBytes: totalLiveThumbBytes,
			stagedCount: 0,
		});
		expect(existsSync(cachedHardlink)).toBe(false);
		expect(existsSync(projectHardlinkSource)).toBe(true);
		expect(existsSync(thumbDir)).toBe(true);
		expect(
			db.getActionHistory(10).find((h) => h.jobId === sub.jobId)?.bytesDelta,
		).toBe(totalLiveThumbBytes);
	});

	test("aborts mid-directory traversal on AbortSignal and records partial freed bytes on cancel", async () => {
		// 1. measureDirTree throws Cancelled when signal is aborted.
		const treeDir = join(sandboxDir, "abort-tree");
		mkdirSync(treeDir, { recursive: true });
		writeFileSync(join(treeDir, "01-first.bin"), "A".repeat(4096));
		writeFileSync(join(treeDir, "02-second.bin"), "B".repeat(4096));
		const subTree = join(treeDir, "03-sub");
		mkdirSync(subTree, { recursive: true });
		writeFileSync(join(subTree, "03-nested.bin"), "C".repeat(4096));

		const preAborted = new AbortController();
		preAborted.abort();
		expect(() => measureDirTree(treeDir, preAborted.signal)).toThrow(AppError);

		// 2. cleanDirectoryContentsUnprivileged aborts mid-dir after unlinking 01-first.bin.
		const midController = new AbortController();
		const freed: number[] = [];
		let caught: unknown;
		try {
			cleanDirectoryContentsUnprivileged(treeDir, {
				signal: midController.signal,
				onEntryFreed: (bytes) => {
					freed.push(bytes);
					midController.abort();
				},
			});
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(AppError);
		expect((caught as AppError).code).toBe("Cancelled");
		expect(freed).toHaveLength(1);
		expect(existsSync(join(treeDir, "01-first.bin"))).toBe(false);
		expect(existsSync(join(treeDir, "02-second.bin"))).toBe(true);
		expect(existsSync(join(subTree, "03-nested.bin"))).toBe(true);

		// 3. CleanerService.applyTargets records partial live freed bytes when cancelled mid-unprivileged apply.
		const ffCache = join(env.xdgCacheHome, "mozilla", "firefox");
		mkdirSync(ffCache, { recursive: true });
		const ffFile = join(ffCache, "ff.bin");
		writeFileSync(ffFile, "F".repeat(8192));
		const ffSt = lstatSync(ffFile);
		const expectedFfBytes = Number(ffSt.blocks) * 512 || Number(ffSt.size);

		const chromCache = join(env.xdgCacheHome, "chromium");
		mkdirSync(chromCache, { recursive: true });
		const chromFile = join(chromCache, "chrom.bin");
		writeFileSync(chromFile, "C".repeat(4096));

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

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env,
		});

		const preview = await cleaner.runPreviewNow();
		const sub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:mid-cancel",
			argvPreview: ["cleaner-test-mid-cancel"],
			run: async (ctx) => {
				const wrappedCtx = {
					...ctx,
					log: (stream: "stdout" | "stderr" | "meta", line: string) => {
						ctx.log(stream, line);
						if (line.includes("Removing Chromium cache")) {
							void supervisor.cancelJob(ctx.jobId);
						}
					},
				};
				await cleaner.applyTargets(wrappedCtx, ["browser_caches"], {
					previewItems: preview.items,
				});
			},
		});
		const job = await waitForCleanerJob(db, sub.jobId);
		expect(job.status).toBe("cancelled");

		expect(existsSync(ffFile)).toBe(false);
		expect(existsSync(chromFile)).toBe(true);
		const cancelHist = db
			.getActionHistory(10)
			.find((h) => h.jobId === sub.jobId);
		expect(cancelHist?.status).toBe("cancelled");
		expect(cancelHist?.bytesDelta).toBe(expectedFfBytes);
		expect(cancelHist?.inspector.paths).toEqual(["browser_caches"]);
	});

	test("marks priv-only applyTargets committed after deferred-cancel + shutdown race", async () => {
		const dnfCache = join(sandboxDir, "var", "cache", "dnf");
		mkdirSync(dnfCache, { recursive: true });
		writeFileSync(join(dnfCache, "pkg.rpm"), "x".repeat(4096));

		const sandboxEnv: CleanerEnvironment = {
			...env,
			varCacheRoot: join(sandboxDir, "var", "cache"),
		};

		let activeCleanId: string | null = null;
		let frameEmitter: ((f: Record<string, unknown>) => void) | undefined;
		let exitCb: ((code: number, stderr: string) => void) | undefined;
		let resolveStarted!: () => void;
		const cleanStarted = new Promise<void>((r) => {
			resolveStarted = r;
		});
		let resolveDeferred!: () => void;
		const deferredSent = new Promise<void>((r) => {
			resolveDeferred = r;
		});
		let resolveShutdown!: () => void;
		const shutdownReceived = new Promise<void>((r) => {
			resolveShutdown = r;
		});

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameEmitter?.({
						type: "ready",
						protocol: 1,
						mode: "session",
						pid: 7009,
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
							resolveShutdown();
							return;
						}
						if (req.action === "pkg_clean_cache") {
							activeCleanId = req.id;
							frameEmitter?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolveStarted();
						} else if (req.action === "cancel" && req.target_id) {
							frameEmitter?.({
								type: "cancel_deferred",
								id: req.target_id,
							});
							resolveDeferred();
						}
					},
					onFrame: (cb) => {
						frameEmitter = cb;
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

		const privMgr = new PrivilegeSessionManager(bus, transport);
		privMgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: ["dnf"],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: true,
			hasPolkitAgent: true,
			hasHelperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			hasFwupd: false,
			hasPkexec: true,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: privMgr,
			trashService,
			getCapabilities: () => caps,
			env: sandboxEnv,
		});

		const { previewHash } = await cleaner.runPreviewNow();
		const job = cleaner.startApply(["pkg_cache_old"], {
			expectedHash: previewHash,
		});

		await cleanStarted;
		await supervisor.cancelJob(job.jobId);
		await deferredSent;
		await Bun.sleep(10);

		frameEmitter?.({
			type: "phase",
			id: activeCleanId,
			phase: "verifying",
			cancel_mode: "immediate",
		});
		frameEmitter?.({
			type: "result",
			id: activeCleanId,
			ok: true,
			data: { exitCode: 0 },
		});

		await shutdownReceived;
		await supervisor.cancelJob(job.jobId);
		exitCb?.(0, "");
		await Bun.sleep(40);

		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
	});

	test("mixed priv+unpriv deferred-cancel skips unpriv (cancelled), while unpriv sync cancel after applyTargets ends succeeded", async () => {
		const dnfCache = join(sandboxDir, "var", "cache", "dnf");
		mkdirSync(dnfCache, { recursive: true });
		writeFileSync(join(dnfCache, "pkg.rpm"), "x".repeat(4096));

		const thumbDir = join(env.xdgCacheHome, "thumbnails", "normal");
		mkdirSync(thumbDir, { recursive: true });
		const thumbFile = join(thumbDir, "thumb.png");
		writeFileSync(thumbFile, "thumb-bytes");

		const sandboxEnv: CleanerEnvironment = {
			...env,
			varCacheRoot: join(sandboxDir, "var", "cache"),
		};

		let activeCleanId: string | null = null;
		let frameEmitter: ((f: Record<string, unknown>) => void) | undefined;
		let resolveStarted!: () => void;
		const cleanStarted = new Promise<void>((r) => {
			resolveStarted = r;
		});
		let resolveDeferred!: () => void;
		const deferredSent = new Promise<void>((r) => {
			resolveDeferred = r;
		});

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameEmitter?.({
						type: "ready",
						protocol: 1,
						mode: "session",
						pid: 7010,
					});
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "shutdown") return;
						if (req.action === "pkg_clean_cache") {
							activeCleanId = req.id;
							frameEmitter?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolveStarted();
						} else if (req.action === "cancel" && req.target_id) {
							frameEmitter?.({
								type: "cancel_deferred",
								id: req.target_id,
							});
							resolveDeferred();
						}
					},
					onFrame: (cb) => {
						frameEmitter = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const privMgr = new PrivilegeSessionManager(bus, transport);
		privMgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: ["dnf"],
			snapshotTools: [],
			isImmutableOs: false,
			hasSystemd: true,
			hasPolkitAgent: true,
			hasHelperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			hasFwupd: false,
			hasPkexec: true,
			hasJournalctl: false,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: privMgr,
			trashService,
			getCapabilities: () => caps,
			env: sandboxEnv,
		});

		// 2(a) Mixed priv + unpriv deferred cancel -> skips unpriv, job ends 'cancelled'
		const preview1 = await cleaner.runPreviewNow();
		const mixedJob = cleaner.startApply(["pkg_cache_old", "thumbnails"], {
			expectedHash: preview1.previewHash,
		});
		await cleanStarted;
		await supervisor.cancelJob(mixedJob.jobId);
		await deferredSent;
		await Bun.sleep(10);
		frameEmitter?.({
			type: "result",
			id: activeCleanId,
			ok: true,
			data: { exitCode: 0 },
		});
		await Bun.sleep(40);
		expect(db.getJob(mixedJob.jobId)?.status).toBe("cancelled");
		expect(existsSync(thumbFile)).toBe(true);

		// 2(b) Unpriv-only sync cancel fired right as applyTargets records history -> job ends 'succeeded'
		const preview2 = await cleaner.runPreviewNow();
		const origRecordHistory = db.recordActionHistory.bind(db);
		let racedCancel = false;
		db.recordActionHistory = (entry) => {
			origRecordHistory(entry);
			if (!racedCancel && entry.domain === "cleaner" && entry.jobId) {
				racedCancel = true;
				void supervisor.cancelJob(entry.jobId);
			}
		};
		try {
			const unprivJob = cleaner.startApply(["thumbnails"], {
				expectedHash: preview2.previewHash,
			});
			await Bun.sleep(40);
			expect(racedCancel).toBe(true);
			expect(db.getJob(unprivJob.jobId)?.status).toBe("succeeded");
			expect(existsSync(thumbFile)).toBe(false);
		} finally {
			db.recordActionHistory = origRecordHistory;
		}
	});

	test("multi-target privileged startApply with cancel_deferred + CommandFailed sets jobs.status and action_history.status to failed", async () => {
		const dnfCache = join(sandboxDir, "var", "cache", "dnf");
		mkdirSync(dnfCache, { recursive: true });
		writeFileSync(join(dnfCache, "pkg.rpm"), "x".repeat(4096));

		const sandboxEnv: CleanerEnvironment = {
			...env,
			varCacheRoot: join(sandboxDir, "var", "cache"),
		};

		let pkgReqId: string | null = null;
		let frameEmitter: ((f: Record<string, unknown>) => void) | undefined;
		let resolvePkgStarted!: () => void;
		const pkgStarted = new Promise<void>((r) => {
			resolvePkgStarted = r;
		});

		const transport: HelperTransport = {
			async spawn(): Promise<HelperProcessHandle> {
				setTimeout(() => {
					frameEmitter?.({
						type: "ready",
						protocol: 1,
						mode: "session",
						pid: 7011,
					});
				}, 5);
				return {
					sendLine: (line) => {
						const req = JSON.parse(line) as {
							id: string;
							action: string;
							target_id?: string;
						};
						if (req.action === "shutdown") return;
						if (req.action === "journal_vacuum") {
							frameEmitter?.({
								type: "result",
								id: req.id,
								ok: true,
								data: { exitCode: 0, freedBytes: 1024 },
							});
						} else if (req.action === "pkg_clean_cache") {
							pkgReqId = req.id;
							frameEmitter?.({
								type: "phase",
								id: req.id,
								phase: "preparing",
								cancel_mode: "immediate",
							});
							resolvePkgStarted();
						} else if (req.action === "cancel" && req.target_id) {
							frameEmitter?.({
								type: "cancel_deferred",
								id: req.target_id,
							});
							if (pkgReqId) {
								frameEmitter?.({
									type: "error",
									id: pkgReqId,
									code: "CommandFailed",
									message: "dnf clean failed",
								});
							}
						}
					},
					onFrame: (cb) => {
						frameEmitter = cb;
					},
					onExit: () => {},
					close: () => {},
				};
			},
		};

		const privMgr = new PrivilegeSessionManager(bus, transport);
		privMgr.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "10m",
		});

		const caps: SystemCapabilities = {
			distroId: "fedora",
			distroName: "Fedora",
			distroFamily: "fedora",
			packageManagers: ["dnf"],
			snapshotTools: [],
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
			networkOnline: true,
		};

		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				if (argv[0] === "journalctl") {
					return {
						exitCode: 0,
						stdout:
							"Archived and active journals take up 64.0M in the file system.",
						stderr: "",
					};
				}
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			async stream() {
				return { exitCode: 0, stdout: "", stderr: "" };
			},
		};

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner,
			privilegeSession: privMgr,
			trashService,
			getCapabilities: () => caps,
			env: sandboxEnv,
		});

		const preview = await cleaner.runPreviewNow();
		const job = cleaner.startApply(["journal_vacuum", "pkg_cache_old"], {
			expectedHash: preview.previewHash,
		});

		await pkgStarted;
		await supervisor.cancelJob(job.jobId);
		const rec = await waitForCleanerJob(db, job.jobId);

		expect(rec.status).toBe("failed");
		const history = db
			.getActionHistory(10)
			.find((h) => h.jobId === job.jobId && h.actionType === "cleanup_apply");
		expect(history?.status).toBe("failed");
		expect(history?.summary).toContain("before failed");
	});

	test("downloads_old includes dangling symlinks in >1GB cross-FS preflight and same-FS staging", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const danglingCrossFs = join(downloadsDir, "dangling-crossfs.iso");
		symlinkSync(join(sandboxDir, "missing-target-crossfs"), danglingCrossFs);

		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 91 * 24 * 60 * 60 * 1000,
		};

		const expectedBytes = 1_500_000_000;
		const crossFsTrash = new TrashService(db, bus, {
			lstat: (targetPath) => {
				const st = lstatSync(targetPath);
				if (targetPath === danglingCrossFs) {
					return {
						dev: Number(st.dev) + 1,
						ino: Number(st.ino),
						mode: Number(st.mode),
						blocks: 0,
						size: expectedBytes,
						isSymbolicLink: () => true,
						isDirectory: () => false,
					};
				}
				return st;
			},
			availableBytes: () => 10 * 1024 ** 3,
		});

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

		// 3(a) >1 GB cross-FS dangling symlink triggers confirmLargeCrossFs preflight
		const cleanerCrossFs = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: crossFsTrash,
			getCapabilities: () => caps,
			env: futureEnv,
		});
		const previewCrossFs = await cleanerCrossFs.runPreviewNow();

		let caught: unknown;
		try {
			cleanerCrossFs.startApply(["downloads_old"], {
				expectedHash: previewCrossFs.previewHash,
			});
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(AppError);
		expect((caught as AppError).code).toBe("ValidationError");
		expect((caught as AppError).meta).toEqual({
			kind: "confirmLargeCrossFs",
			crossFsBytes: expectedBytes,
		});

		// 3(b) Same-FS dangling symlink is staged to trash and removed from Downloads
		rmSync(danglingCrossFs, { force: true });
		const danglingSameFs = join(downloadsDir, "dangling-samefs.bin");
		symlinkSync(join(sandboxDir, "missing-target-samefs"), danglingSameFs);

		const cleanerSameFs = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			env: futureEnv,
		});
		const previewSameFs = await cleanerSameFs.runPreviewNow();
		const job = cleanerSameFs.startApply(["downloads_old"], {
			expectedHash: previewSameFs.previewHash,
		});
		await Bun.sleep(40);
		expect(db.getJob(job.jobId)?.status).toBe("succeeded");
		expect(() => lstatSync(danglingSameFs)).toThrow();
		expect(db.listTrashItems(false)).toHaveLength(1);
	});

	const makeEmptyCaps = (): SystemCapabilities => ({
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
	});

	const makeTestCtx = (
		jobId: string,
		signal: AbortSignal,
	): JobExecutionContext => {
		db.insertJob({
			id: jobId,
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			status: "running",
			cancelMode: "immediate",
			progressPct: 0,
			argvPreview: [],
			createdAt: Date.now(),
		});
		return {
			jobId,
			signal,
			log: () => {},
			setPhase: () => {},
			setProgress: () => {},
			deferCancel: () => false,
		};
	};

	const seedTestJob = (jobId: string) => {
		db.insertJob({
			id: jobId,
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			status: "running",
			cancelMode: "immediate",
			progressPct: 0,
			argvPreview: [],
			createdAt: Date.now(),
		});
	};

	const expectPreviewDrifted = (fn: () => unknown) => {
		let caught: unknown;
		try {
			fn();
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(AppError);
		expect((caught as AppError).code).toBe("PreviewDrifted");
	};

	test("downloads_old mid-loop Cancelled via applyTargets invalidates preview and DB snapshot", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const dl1 = join(downloadsDir, "old-1.iso");
		const dl2 = join(downloadsDir, "old-2.iso");
		writeFileSync(dl1, "A".repeat(4096));
		writeFileSync(dl2, "B".repeat(4096));

		const ac = new AbortController();
		let renameCalls = 0;
		const probeTrash = new TrashService(db, bus, {
			rename: (oldPath, newPath) => {
				renameSync(oldPath, newPath);
				renameCalls += 1;
				if (renameCalls === 1) {
					ac.abort();
				}
			},
		});
		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
		};
		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: probeTrash,
			getCapabilities: makeEmptyCaps,
			env: futureEnv,
		});

		const preview = await cleaner.runPreviewNow();
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);

		let caught: unknown;
		try {
			await cleaner.applyTargets(
				makeTestCtx("job-dl-cancel", ac.signal),
				["downloads_old"],
				{ previewItems: preview.items },
			);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(AppError);
		expect((caught as AppError).code).toBe("Cancelled");

		expect(db.listTrashItems(false)).toHaveLength(1);
		expect([dl1, dl2].filter((p) => existsSync(p))).toHaveLength(1);

		const hist = db
			.getActionHistory(10)
			.filter((h) => h.jobId === "job-dl-cancel");
		expect(
			hist.filter(
				(h) => h.actionType === "trash_stage" && h.status === "cancelled",
			),
		).toHaveLength(1);
		expect(hist.filter((h) => h.actionType === "cleanup_apply")).toHaveLength(
			0,
		);

		expect(cleaner.getLatestPreview()).toEqual({ items: [], previewHash: "" });
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
		expectPreviewDrifted(() =>
			cleaner.startApply(["downloads_old"], {
				expectedHash: preview.previewHash,
			}),
		);
	});

	test("downloads_old mid-loop FS error via startApply invalidates preview and DB snapshot", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const dl1 = join(downloadsDir, "old-1.iso");
		const dl2 = join(downloadsDir, "old-2.iso");
		writeFileSync(dl1, "A".repeat(4096));
		writeFileSync(dl2, "B".repeat(4096));

		let renameCalls = 0;
		const probeTrash = new TrashService(db, bus, {
			rename: (oldPath, newPath) => {
				renameCalls += 1;
				if (renameCalls === 2) {
					const err = new Error(
						"EACCES: permission denied",
					) as NodeJS.ErrnoException;
					err.code = "EACCES";
					throw err;
				}
				renameSync(oldPath, newPath);
			},
		});
		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
		};
		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: probeTrash,
			getCapabilities: makeEmptyCaps,
			env: futureEnv,
		});

		const preview = await cleaner.runPreviewNow();
		const sub = cleaner.startApply(["downloads_old"], {
			expectedHash: preview.previewHash,
		});
		const job = await waitForCleanerJob(db, sub.jobId);
		expect(job.status).toBe("failed");

		expect(db.listTrashItems(false)).toHaveLength(1);
		expect([dl1, dl2].filter((p) => existsSync(p))).toHaveLength(1);

		const hist = db.getActionHistory(10).filter((h) => h.jobId === sub.jobId);
		expect(
			hist.filter(
				(h) => h.actionType === "trash_stage" && h.status === "failed",
			),
		).toHaveLength(1);
		expect(cleaner.getLatestPreview()).toEqual({ items: [], previewHash: "" });
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
		expectPreviewDrifted(() =>
			cleaner.startApply(["downloads_old"], {
				expectedHash: preview.previewHash,
			}),
		);
	});

	test("prune_staging_trash mid-loop Cancelled via applyTargets invalidates preview and DB snapshot", async () => {
		const seedDir = join(env.homeDir, "seed");
		mkdirSync(seedDir, { recursive: true });
		const f1 = join(seedDir, "staged-1.bin");
		const f2 = join(seedDir, "staged-2.bin");
		writeFileSync(f1, "A".repeat(4096));
		writeFileSync(f2, "B".repeat(4096));
		seedTestJob("seed-job");
		trashService.stagePaths("seed-job", "cleaner", [f1, f2]);

		const ac = new AbortController();
		let rmCalls = 0;
		const probeTrash = new TrashService(db, bus, {
			rm: (p, opts) => {
				rmSync(p, opts);
				rmCalls += 1;
				if (rmCalls === 1) {
					ac.abort();
				}
			},
		});
		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: probeTrash,
			getCapabilities: makeEmptyCaps,
			env,
		});

		const preview = await cleaner.runPreviewNow();
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);

		let caught: unknown;
		try {
			await cleaner.applyTargets(
				makeTestCtx("job-purge-cancel", ac.signal),
				["prune_staging_trash"],
				{ previewItems: preview.items },
			);
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(AppError);
		expect((caught as AppError).code).toBe("Cancelled");

		expect(db.listTrashItems(false)).toHaveLength(1);
		const hist = db
			.getActionHistory(10)
			.filter((h) => h.jobId === "job-purge-cancel");
		expect(
			hist.filter(
				(h) => h.actionType === "trash_purge" && h.status === "cancelled",
			),
		).toHaveLength(1);
		expect(hist.filter((h) => h.actionType === "cleanup_apply")).toHaveLength(
			0,
		);

		expect(cleaner.getLatestPreview()).toEqual({ items: [], previewHash: "" });
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
		expectPreviewDrifted(() =>
			cleaner.startApply(["prune_staging_trash"], {
				confirmHighFriction: true,
				expectedHash: preview.previewHash,
			}),
		);
	});

	test("prune_staging_trash mid-loop FS error via startApply invalidates preview and DB snapshot", async () => {
		const seedDir = join(env.homeDir, "seed");
		mkdirSync(seedDir, { recursive: true });
		const f1 = join(seedDir, "staged-1.bin");
		const f2 = join(seedDir, "staged-2.bin");
		writeFileSync(f1, "A".repeat(4096));
		writeFileSync(f2, "B".repeat(4096));
		seedTestJob("seed-job");
		trashService.stagePaths("seed-job", "cleaner", [f1, f2]);

		let rmCalls = 0;
		const probeTrash = new TrashService(db, bus, {
			rm: (p, opts) => {
				rmCalls += 1;
				if (rmCalls === 2) {
					const err = new Error(
						"EPERM: operation not permitted",
					) as NodeJS.ErrnoException;
					err.code = "EPERM";
					throw err;
				}
				rmSync(p, opts);
			},
		});
		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: probeTrash,
			getCapabilities: makeEmptyCaps,
			env,
		});

		const preview = await cleaner.runPreviewNow();
		const sub = cleaner.startApply(["prune_staging_trash"], {
			confirmHighFriction: true,
			expectedHash: preview.previewHash,
		});
		const job = await waitForCleanerJob(db, sub.jobId);
		expect(job.status).toBe("failed");

		expect(db.listTrashItems(false)).toHaveLength(1);
		const hist = db.getActionHistory(10).filter((h) => h.jobId === sub.jobId);
		expect(
			hist.filter(
				(h) => h.actionType === "trash_purge" && h.status === "failed",
			),
		).toHaveLength(1);

		expect(cleaner.getLatestPreview()).toEqual({ items: [], previewHash: "" });
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
		expectPreviewDrifted(() =>
			cleaner.startApply(["prune_staging_trash"], {
				confirmHighFriction: true,
				expectedHash: preview.previewHash,
			}),
		);
	});

	test("EXDEV partial dir rm failure still fires onItemStaged and invalidates preview", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		const oldDir = join(downloadsDir, "old-dir");
		mkdirSync(oldDir, { recursive: true });
		writeFileSync(join(oldDir, "nested.bin"), "N".repeat(4096));

		const probeTrash = new TrashService(db, bus, {
			rename: () => {
				const err = new Error(
					"EXDEV: cross-device link",
				) as NodeJS.ErrnoException;
				err.code = "EXDEV";
				throw err;
			},
			rm: () => {
				const err = new Error(
					"EACCES: permission denied",
				) as NodeJS.ErrnoException;
				err.code = "EACCES";
				throw err;
			},
		});
		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
		};
		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: probeTrash,
			getCapabilities: makeEmptyCaps,
			env: futureEnv,
		});

		const preview = await cleaner.runPreviewNow();
		const sub = cleaner.startApply(["downloads_old"], {
			expectedHash: preview.previewHash,
		});
		const job = await waitForCleanerJob(db, sub.jobId);
		expect(job.status).toBe("failed");

		expect(db.listTrashItems(false)).toHaveLength(1);
		expect(cleaner.getLatestPreview()).toEqual({ items: [], previewHash: "" });
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
	});

	test("item-1 failure preserves preview & snapshot, and TrashService callbacks emit exact DTOs including 0-byte items", async () => {
		// 1. Item-1 EACCES on downloads_old preserves preview & snapshot
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const dl1 = join(downloadsDir, "fail-first.iso");
		writeFileSync(dl1, "F".repeat(4096));

		const failStageTrash = new TrashService(db, bus, {
			rename: () => {
				const err = new Error(
					"EACCES: permission denied",
				) as NodeJS.ErrnoException;
				err.code = "EACCES";
				throw err;
			},
		});
		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
		};
		const cleaner1 = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: failStageTrash,
			getCapabilities: makeEmptyCaps,
			env: futureEnv,
		});
		const preview1 = await cleaner1.runPreviewNow();
		const sub1 = cleaner1.startApply(["downloads_old"], {
			expectedHash: preview1.previewHash,
		});
		expect((await waitForCleanerJob(db, sub1.jobId)).status).toBe("failed");
		expect(cleaner1.getLatestPreview().previewHash).toBe(preview1.previewHash);
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);

		// 2. Item-1 EPERM on prune_staging_trash preserves preview & snapshot
		const seedDir = join(env.homeDir, "seed");
		mkdirSync(seedDir, { recursive: true });
		const s1 = join(seedDir, "staged-fail.bin");
		writeFileSync(s1, "S".repeat(4096));
		seedTestJob("seed-job-1");
		trashService.stagePaths("seed-job-1", "cleaner", [s1]);

		const failPurgeTrash = new TrashService(db, bus, {
			rm: () => {
				const err = new Error(
					"EPERM: operation not permitted",
				) as NodeJS.ErrnoException;
				err.code = "EPERM";
				throw err;
			},
		});
		const cleaner2 = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: failPurgeTrash,
			getCapabilities: makeEmptyCaps,
			env,
		});
		const preview2 = await cleaner2.runPreviewNow();
		const snapshotsBefore2 = db.countScanSnapshots("cleaner-preview", "system");
		const sub2 = cleaner2.startApply(["prune_staging_trash"], {
			confirmHighFriction: true,
			expectedHash: preview2.previewHash,
		});
		expect((await waitForCleanerJob(db, sub2.jobId)).status).toBe("failed");
		expect(cleaner2.getLatestPreview().previewHash).toBe(preview2.previewHash);
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(
			snapshotsBefore2,
		);

		// 3. Direct TrashService.stagePaths callback (0-byte item + partial fail on item 2)
		const zeroFile = join(seedDir, "zero.bin");
		const secondFile = join(seedDir, "second.bin");
		writeFileSync(zeroFile, "");
		writeFileSync(secondFile, "X".repeat(4096));

		let stageRenameCalls = 0;
		const cbStageTrash = new TrashService(db, bus, {
			rename: (oldPath, newPath) => {
				stageRenameCalls += 1;
				if (stageRenameCalls === 2) {
					const err = new Error(
						"EACCES: permission denied",
					) as NodeJS.ErrnoException;
					err.code = "EACCES";
					throw err;
				}
				renameSync(oldPath, newPath);
			},
		});
		const expectedZeroOriginal = realpathSync(zeroFile);
		const stagedEvents: TrashItemDto[] = [];
		seedTestJob("cb-stage-job");
		expect(() =>
			cbStageTrash.stagePaths(
				"cb-stage-job",
				"cleaner",
				[zeroFile, secondFile],
				{
					onItemStaged: (item) => stagedEvents.push(item),
				},
			),
		).toThrow();
		expect(stagedEvents).toHaveLength(1);
		expect(stagedEvents[0]).toMatchObject({
			jobId: "cb-stage-job",
			originalPath: expectedZeroOriginal,
			sizeBytes: 0,
			isDir: false,
			itemCount: 1,
			status: "staged",
			resolvedAt: null,
		});

		// 4. Direct TrashService.purgeItems callback (partial fail on item 2)
		const activeIds = db.listTrashItems(false).map((t) => t.id);
		expect(activeIds).toHaveLength(2);
		let purgeRmCalls = 0;
		const cbPurgeTrash = new TrashService(db, bus, {
			rm: (p, opts) => {
				purgeRmCalls += 1;
				if (purgeRmCalls === 2) {
					const err = new Error(
						"EPERM: operation not permitted",
					) as NodeJS.ErrnoException;
					err.code = "EPERM";
					throw err;
				}
				rmSync(p, opts);
			},
		});
		const purgedEvents: TrashItemDto[] = [];
		seedTestJob("cb-purge-job");
		expect(() =>
			cbPurgeTrash.purgeItems("cb-purge-job", activeIds, {
				onItemPurged: (item) => purgedEvents.push(item),
			}),
		).toThrow();
		expect(purgedEvents).toHaveLength(1);
		expect(purgedEvents[0]).toMatchObject({
			status: "purged",
			resolvedAt: expect.any(Number),
		});

		// 5. 0-byte downloads_old item followed by item-2 failure still invalidates preview (record(0, 1))
		const zeroDl = join(downloadsDir, "zero-dl.bin");
		writeFileSync(zeroDl, "");
		let zeroStageCalls = 0;
		const zeroStageTrash = new TrashService(db, bus, {
			rename: (oldPath, newPath) => {
				zeroStageCalls += 1;
				if (zeroStageCalls === 2) {
					const err = new Error(
						"EACCES: permission denied",
					) as NodeJS.ErrnoException;
					err.code = "EACCES";
					throw err;
				}
				renameSync(oldPath, newPath);
			},
		});
		const cleanerZero = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: zeroStageTrash,
			getCapabilities: makeEmptyCaps,
			env: futureEnv,
		});
		const previewZero = await cleanerZero.runPreviewNow();
		const subZero = cleanerZero.startApply(["downloads_old"], {
			expectedHash: previewZero.previewHash,
		});
		expect((await waitForCleanerJob(db, subZero.jobId)).status).toBe("failed");
		expect(cleanerZero.getLatestPreview()).toEqual({
			items: [],
			previewHash: "",
		});
		expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
	});

	test("applyPrivilegedTargetsWithSession invalidates preview on applied > 0 (success, continueOnError partial, mid-loop cancel) and preserves on applied === 0 (PolkitDenied, empty)", async () => {
		const assertInvalidated = (
			cleaner: CleanerService,
			caps: SystemCapabilities,
			runner: CommandRunner,
			staleHash: string,
		) => {
			expect(cleaner.getLatestPreview()).toEqual({
				items: [],
				previewHash: "",
			});
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
			const freshCleaner = new CleanerService({
				supervisor,
				db,
				runner,
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService,
				getCapabilities: () => caps,
				env,
			});
			expect(freshCleaner.getLatestPreview()).toEqual({
				items: [],
				previewHash: "",
			});
			expectPreviewDrifted(() =>
				cleaner.startApply(["journal_vacuum"], { expectedHash: staleHash }),
			);
		};

		const makePrivEnv = (opts: {
			failCoredump?: boolean;
			polkitDenied?: boolean;
			onJournalSuccess?: () => void;
		}) => {
			const caps: SystemCapabilities = {
				...makeEmptyCaps(),
				hasJournalctl: true,
				hasHelperInstalled: true,
				helperPath: "/usr/lib/prune/prune-helper-session",
				hasPolkitAgent: true,
				hasPkexec: true,
			};
			const coredumpFile = join(env.coredumpDir, "core.123");
			writeFileSync(coredumpFile, "C".repeat(4096));

			const runner: CommandRunner = {
				hasBinary: (bin) => bin === "journalctl",
				async run(argv) {
					if (argv[0] === "journalctl" && argv[1] === "--disk-usage") {
						return {
							exitCode: 0,
							stdout:
								"Archived and active journals take up 32.0M in the file system.\n",
							stderr: "",
						};
					}
					return { exitCode: 1, stdout: "", stderr: "" };
				},
				async stream() {
					return { exitCode: 1, stdout: "", stderr: "" };
				},
			};

			const transport: HelperTransport = {
				async spawn(): Promise<HelperProcessHandle> {
					if (opts.polkitDenied) {
						throw new AppError("PolkitDenied", "User cancelled authentication");
					}
					let frameCb: ((f: Record<string, unknown>) => void) | undefined;
					setTimeout(() => {
						frameCb?.({
							type: "ready",
							protocol: 1,
							mode: "session",
							pid: 7100,
						});
					}, 5);
					return {
						sendLine: (line) => {
							const req = JSON.parse(line) as { id: string; action: string };
							if (req.action === "shutdown") return;
							setTimeout(() => {
								if (req.action === "journal_vacuum") {
									frameCb?.({
										type: "result",
										id: req.id,
										ok: true,
										data: { freedBytes: 32 * 1024 * 1024 },
									});
									opts.onJournalSuccess?.();
								} else if (req.action === "coredump_clean") {
									if (opts.failCoredump) {
										frameCb?.({
											type: "error",
											id: req.id,
											code: "CommandFailed",
											message: "coredump clean failed",
										});
									} else {
										frameCb?.({
											type: "result",
											id: req.id,
											ok: true,
											data: { freedBytes: 4096 },
										});
									}
								}
							}, 2);
						},
						onFrame: (cb) => {
							frameCb = cb;
						},
						onExit: () => {},
						close: () => {},
					};
				},
			};

			const privMgr = new PrivilegeSessionManager(bus, transport);
			privMgr.configure({
				helperInstalled: true,
				helperPath: caps.helperPath,
				polkitAgentDetected: true,
				leaseTimeout: "after-task",
			});
			const cleaner = new CleanerService({
				supervisor,
				db,
				runner,
				privilegeSession: privMgr,
				trashService,
				getCapabilities: () => caps,
				env,
			});
			return { caps, runner, privMgr, cleaner };
		};

		// 1. Success -> invalidates preview
		{
			const { caps, runner, privMgr, cleaner } = makePrivEnv({});
			const preview = await cleaner.runPreviewNow();
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(1);
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:priv-success",
				argvPreview: ["priv-success"],
				run: async (ctx) => {
					await privMgr.runJobTask("session", ctx, async (priv) => {
						await cleaner.applyPrivilegedTargetsWithSession(
							ctx,
							priv,
							["journal_vacuum"],
							{ previewItems: preview.items },
						);
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
			assertInvalidated(cleaner, caps, runner, preview.previewHash);
		}

		// 2. continueOnError partial error -> invalidates preview
		{
			const { caps, runner, privMgr, cleaner } = makePrivEnv({
				failCoredump: true,
			});
			const preview = await cleaner.runPreviewNow();
			let res:
				| Awaited<
						ReturnType<CleanerService["applyPrivilegedTargetsWithSession"]>
				  >
				| undefined;
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:priv-partial",
				argvPreview: ["priv-partial"],
				run: async (ctx) => {
					await privMgr.runJobTask("session", ctx, async (priv) => {
						res = await cleaner.applyPrivilegedTargetsWithSession(
							ctx,
							priv,
							["journal_vacuum", "coredumps"],
							{ continueOnError: true, previewItems: preview.items },
						);
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
			expect(res?.applied).toEqual(["journal_vacuum"]);
			expect(res?.errors).toHaveLength(1);
			assertInvalidated(cleaner, caps, runner, preview.previewHash);
		}

		// 3. Mid-loop Cancelled -> invalidates preview
		{
			let jobIdToCancel = "";
			const { caps, runner, privMgr, cleaner } = makePrivEnv({
				onJournalSuccess: () => {
					void supervisor.cancelJob(jobIdToCancel);
				},
			});
			const preview = await cleaner.runPreviewNow();
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:priv-cancel",
				argvPreview: ["priv-cancel"],
				run: async (ctx) => {
					await privMgr.runJobTask("session", ctx, async (priv) => {
						await cleaner.applyPrivilegedTargetsWithSession(
							ctx,
							priv,
							["journal_vacuum", "coredumps"],
							{ previewItems: preview.items },
						);
					});
				},
			});
			jobIdToCancel = sub.jobId;
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("cancelled");
			assertInvalidated(cleaner, caps, runner, preview.previewHash);
		}

		// 4. PolkitDenied (applied === 0) -> preserves preview
		{
			const { privMgr, cleaner } = makePrivEnv({ polkitDenied: true });
			const preview = await cleaner.runPreviewNow();
			const snapshotsBefore = db.countScanSnapshots(
				"cleaner-preview",
				"system",
			);
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:priv-polkit-denied",
				argvPreview: ["priv-polkit-denied"],
				run: async (ctx) => {
					await privMgr.runJobTask("session", ctx, async (priv) => {
						await cleaner.applyPrivilegedTargetsWithSession(
							ctx,
							priv,
							["journal_vacuum"],
							{ previewItems: preview.items },
						);
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("failed");
			expect(cleaner.getLatestPreview().previewHash).toBe(preview.previewHash);
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(
				snapshotsBefore,
			);
		}

		// 5. Empty targets [] (applied === 0) -> preserves preview
		{
			const { privMgr, cleaner } = makePrivEnv({});
			const preview = await cleaner.runPreviewNow();
			const snapshotsBefore = db.countScanSnapshots(
				"cleaner-preview",
				"system",
			);
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:priv-empty",
				argvPreview: ["priv-empty"],
				run: async (ctx) => {
					await privMgr.runJobTask("session", ctx, async (priv) => {
						await cleaner.applyPrivilegedTargetsWithSession(ctx, priv, [], {
							previewItems: preview.items,
						});
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
			expect(cleaner.getLatestPreview().previewHash).toBe(preview.previewHash);
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(
				snapshotsBefore,
			);
		}
	});

	test("applyUnprivilegedTargets invalidates preview on applied > 0 (success, mid-loop cancel, downloads_old/prune_staging_trash mid-run EACCES) and preserves on applied === 0 (item-1 EACCES, full TOCTOU skip, empty)", async () => {
		const assertInvalidated = (
			cleaner: CleanerService,
			customTrash: TrashService,
			customEnv: CleanerEnvironment,
			staleHash: string,
		) => {
			expect(cleaner.getLatestPreview()).toEqual({
				items: [],
				previewHash: "",
			});
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(0);
			const freshCleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService: customTrash,
				getCapabilities: makeEmptyCaps,
				env: customEnv,
			});
			expect(freshCleaner.getLatestPreview()).toEqual({
				items: [],
				previewHash: "",
			});
			expectPreviewDrifted(() =>
				cleaner.startApply(["thumbnails"], { expectedHash: staleHash }),
			);
		};

		// 1. Success -> invalidates preview
		{
			const thumbDir = join(env.xdgCacheHome, "thumbnails");
			mkdirSync(thumbDir, { recursive: true });
			writeFileSync(join(thumbDir, "u1.png"), "T".repeat(4096));
			const cleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService,
				getCapabilities: makeEmptyCaps,
				env,
			});
			const preview = await cleaner.runPreviewNow();
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:unpriv-success",
				argvPreview: ["unpriv-success"],
				run: async (ctx) => {
					cleaner.applyUnprivilegedTargets(ctx, ["thumbnails"], {
						previewItems: preview.items,
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
			assertInvalidated(cleaner, trashService, env, preview.previewHash);
		}

		// 2. Single-call applyUnprivilegedTargets mid-loop Cancelled -> invalidates preview
		{
			const thumbDir = join(env.xdgCacheHome, "thumbnails");
			mkdirSync(thumbDir, { recursive: true });
			writeFileSync(join(thumbDir, "u2b.png"), "T".repeat(4096));
			const downloadsDir = join(env.homeDir, "Downloads");
			mkdirSync(downloadsDir, { recursive: true });
			writeFileSync(join(downloadsDir, "old-u2b.iso"), "D".repeat(4096));

			const ac = new AbortController();
			const futureEnv: CleanerEnvironment = {
				...env,
				nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
			};
			const abortTrash = new TrashService(db, bus, {
				rename: (oldPath, newPath) => {
					renameSync(oldPath, newPath);
					ac.abort();
				},
			});
			const cleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService: abortTrash,
				getCapabilities: makeEmptyCaps,
				env: futureEnv,
			});
			const preview = await cleaner.runPreviewNow();
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:unpriv-mid-cancel",
				argvPreview: ["unpriv-mid-cancel"],
				run: async (ctx) => {
					const wrappedCtx: JobExecutionContext = {
						...ctx,
						signal: ac.signal,
					};
					cleaner.applyUnprivilegedTargets(
						wrappedCtx,
						["downloads_old", "thumbnails"],
						{ previewItems: preview.items },
					);
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("cancelled");
			assertInvalidated(cleaner, abortTrash, futureEnv, preview.previewHash);
		}

		// 3. downloads_old mid-run EACCES (acc.applied > 0 while acc.historyApplied empty) -> invalidates preview
		{
			const downloadsDir = join(env.homeDir, "Downloads");
			mkdirSync(downloadsDir, { recursive: true });
			writeFileSync(join(downloadsDir, "dl-e1.iso"), "A".repeat(4096));
			writeFileSync(join(downloadsDir, "dl-e2.iso"), "B".repeat(4096));
			let renameCalls = 0;
			const midErrTrash = new TrashService(db, bus, {
				rename: (oldPath, newPath) => {
					renameCalls += 1;
					if (renameCalls === 2) {
						const err = new Error(
							"EACCES: permission denied",
						) as NodeJS.ErrnoException;
						err.code = "EACCES";
						throw err;
					}
					renameSync(oldPath, newPath);
				},
			});
			const futureEnv: CleanerEnvironment = {
				...env,
				nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
			};
			const cleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService: midErrTrash,
				getCapabilities: makeEmptyCaps,
				env: futureEnv,
			});
			const preview = await cleaner.runPreviewNow();
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:unpriv-dl-eacces",
				argvPreview: ["unpriv-dl-eacces"],
				run: async (ctx) => {
					cleaner.applyUnprivilegedTargets(ctx, ["downloads_old"], {
						previewItems: preview.items,
						recordHistory: true,
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("failed");
			expect(
				db
					.getActionHistory(10)
					.filter(
						(h) => h.jobId === sub.jobId && h.actionType === "cleanup_apply",
					),
			).toHaveLength(0);
			assertInvalidated(cleaner, midErrTrash, futureEnv, preview.previewHash);
		}

		// 4. prune_staging_trash mid-run EACCES (acc.applied > 0 while acc.historyApplied empty) -> invalidates preview
		{
			const seedDir = join(env.homeDir, "seed-unpriv");
			mkdirSync(seedDir, { recursive: true });
			const s1 = join(seedDir, "s1.bin");
			const s2 = join(seedDir, "s2.bin");
			writeFileSync(s1, "A".repeat(4096));
			writeFileSync(s2, "B".repeat(4096));
			seedTestJob("seed-unpriv-job");
			trashService.stagePaths("seed-unpriv-job", "cleaner", [s1, s2]);

			let rmCalls = 0;
			const midPurgeErrTrash = new TrashService(db, bus, {
				rm: (path, options) => {
					rmCalls += 1;
					if (rmCalls === 2) {
						const err = new Error(
							"EACCES: permission denied",
						) as NodeJS.ErrnoException;
						err.code = "EACCES";
						throw err;
					}
					rmSync(path, options);
				},
			});
			const futureEnv: CleanerEnvironment = {
				...env,
				nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
			};
			const cleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService: midPurgeErrTrash,
				getCapabilities: makeEmptyCaps,
				env: futureEnv,
			});
			const preview = await cleaner.runPreviewNow();
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:unpriv-purge-eacces",
				argvPreview: ["unpriv-purge-eacces"],
				run: async (ctx) => {
					cleaner.applyUnprivilegedTargets(ctx, ["prune_staging_trash"], {
						previewItems: preview.items,
						recordHistory: true,
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("failed");
			expect(
				db
					.getActionHistory(10)
					.filter(
						(h) => h.jobId === sub.jobId && h.actionType === "cleanup_apply",
					),
			).toHaveLength(0);
			assertInvalidated(
				cleaner,
				midPurgeErrTrash,
				futureEnv,
				preview.previewHash,
			);
		}

		// 5. Item-1 EACCES (applied === 0) -> preserves preview
		{
			const downloadsDir = join(env.homeDir, "Downloads");
			mkdirSync(downloadsDir, { recursive: true });
			writeFileSync(join(downloadsDir, "dl-fail1.iso"), "F".repeat(4096));
			const failFirstTrash = new TrashService(db, bus, {
				rename: () => {
					const err = new Error(
						"EACCES: permission denied",
					) as NodeJS.ErrnoException;
					err.code = "EACCES";
					throw err;
				},
			});
			const futureEnv: CleanerEnvironment = {
				...env,
				nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
			};
			const cleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService: failFirstTrash,
				getCapabilities: makeEmptyCaps,
				env: futureEnv,
			});
			const preview = await cleaner.runPreviewNow();
			const snapshotsBefore = db.countScanSnapshots(
				"cleaner-preview",
				"system",
			);
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:unpriv-item1-eacces",
				argvPreview: ["unpriv-item1-eacces"],
				run: async (ctx) => {
					cleaner.applyUnprivilegedTargets(ctx, ["downloads_old"], {
						previewItems: preview.items,
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("failed");
			expect(cleaner.getLatestPreview().previewHash).toBe(preview.previewHash);
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(
				snapshotsBefore,
			);
		}

		// 6. Full TOCTOU browser skip (applied === 0) -> preserves preview
		{
			const chromConfig = join(env.homeDir, ".config", "chromium");
			mkdirSync(chromConfig, { recursive: true });
			const chromCache = join(env.xdgCacheHome, "chromium");
			mkdirSync(chromCache, { recursive: true });
			writeFileSync(join(chromCache, "cache.bin"), "C".repeat(4096));

			const cleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService,
				getCapabilities: makeEmptyCaps,
				env,
			});
			const preview = await cleaner.runPreviewNow();
			const snapshotsBefore = db.countScanSnapshots(
				"cleaner-preview",
				"system",
			);
			symlinkSync("127.0.0.1-99999", join(chromConfig, "SingletonLock"));

			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:unpriv-toctou-skip",
				argvPreview: ["unpriv-toctou-skip"],
				run: async (ctx) => {
					cleaner.applyUnprivilegedTargets(ctx, ["browser_caches"], {
						previewItems: preview.items,
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
			expect(cleaner.getLatestPreview().previewHash).toBe(preview.previewHash);
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(
				snapshotsBefore,
			);
		}

		// 7. Empty targets [] (applied === 0) -> preserves preview
		{
			const cleaner = new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService,
				getCapabilities: makeEmptyCaps,
				env,
			});
			const preview = await cleaner.runPreviewNow();
			const snapshotsBefore = db.countScanSnapshots(
				"cleaner-preview",
				"system",
			);
			const sub = supervisor.submit({
				domain: "cleaner",
				kind: "cleanup_apply",
				lane: "mutation",
				lockScope: "pkg-db",
				dedupeKey: "cleaner:test:unpriv-empty",
				argvPreview: ["unpriv-empty"],
				run: async (ctx) => {
					cleaner.applyUnprivilegedTargets(ctx, [], {
						previewItems: preview.items,
					});
				},
			});
			expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
			expect(cleaner.getLatestPreview().previewHash).toBe(preview.previewHash);
			expect(db.countScanSnapshots("cleaner-preview", "system")).toBe(
				snapshotsBefore,
			);
		}
	});

	test("combined downloads_old + prune_staging_trash snapshots active staged IDs and purges before staging", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
		};
		const makeCleaner = () =>
			new CleanerService({
				supervisor,
				db,
				runner: createMockRunner(),
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService,
				getCapabilities: makeEmptyCaps,
				env: futureEnv,
			});

		// 1a. Combined ["downloads_old", "prune_staging_trash"] via startApply
		const preOriginalPath = join(sandboxDir, "pre-staged-start.bin");
		writeFileSync(preOriginalPath, "P".repeat(2048));
		seedTestJob("job_seed_pre_1");
		const preStaged = trashService.stagePaths("job_seed_pre_1", "storage", [
			preOriginalPath,
		]);
		const preId = preStaged.stagedItems[0]?.id ?? "";
		expect(preId).not.toBe("");

		const oldIso = join(downloadsDir, "old.iso");
		writeFileSync(oldIso, "I".repeat(4096));

		const cleaner = makeCleaner();
		const preview1 = await cleaner.runPreviewNow();
		const sub1 = cleaner.startApply(["downloads_old", "prune_staging_trash"], {
			expectedHash: preview1.previewHash,
			confirmHighFriction: true,
		});
		expect((await waitForCleanerJob(db, sub1.jobId)).status).toBe("succeeded");

		expect(db.listTrashItems(true).find((t) => t.id === preId)?.status).toBe(
			"purged",
		);
		const hist1 = db.getActionHistory(20).filter((h) => h.jobId === sub1.jobId);
		const purgeRow1 = hist1.find((h) => h.actionType === "trash_purge");
		expect(purgeRow1).toBeDefined();
		expect(purgeRow1?.rollbackRef).toBeNull();
		expect(purgeRow1?.inspector.paths).toContain(preOriginalPath);

		const stageRow1 = hist1.find((h) => h.actionType === "trash_stage");
		expect(stageRow1).toBeDefined();
		expect(stageRow1?.rollbackRef).toMatch(/^tr_/);
		const stagedOldIso = db
			.listTrashItems(false)
			.find((t) => t.originalPath === oldIso);
		expect(stagedOldIso?.status).toBe("staged");
		expect(existsSync(stagedOldIso?.stagedPath ?? "")).toBe(true);

		// 1b. Combined ["downloads_old", "prune_staging_trash"] via direct applyUnprivilegedTargets
		const oldIso2 = join(downloadsDir, "old2.iso");
		writeFileSync(oldIso2, "J".repeat(4096));
		const preview2 = await cleaner.runPreviewNow();
		let directRes:
			| ReturnType<CleanerService["applyUnprivilegedTargets"]>
			| undefined;
		const sub2 = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:direct-unpriv-batch",
			argvPreview: ["direct-unpriv-batch"],
			run: async (ctx) => {
				directRes = cleaner.applyUnprivilegedTargets(
					ctx,
					["downloads_old", "prune_staging_trash"],
					{ previewItems: preview2.items },
				);
			},
		});
		expect((await waitForCleanerJob(db, sub2.jobId)).status).toBe("succeeded");
		expect(directRes?.applied).toEqual([
			"prune_staging_trash",
			"downloads_old",
		]);
		expect(
			db.listTrashItems(true).find((t) => t.id === stagedOldIso?.id)?.status,
		).toBe("purged");
		const stagedOldIso2 = db
			.listTrashItems(false)
			.find((t) => t.originalPath === oldIso2);
		expect(stagedOldIso2?.status).toBe("staged");
		expect(existsSync(stagedOldIso2?.stagedPath ?? "")).toBe(true);
	});

	test("orders prune_staging_trash before downloads_old and executes purge before stage", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
		};

		const seedFile = join(sandboxDir, "order-seed.bin");
		writeFileSync(seedFile, "S".repeat(1024));
		seedTestJob("job_order_seed");
		trashService.stagePaths("job_order_seed", "storage", [seedFile]);

		const dlFile = join(downloadsDir, "order-old.tar");
		writeFileSync(dlFile, "O".repeat(2048));

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: makeEmptyCaps,
			env: futureEnv,
		});
		const preview = await cleaner.runPreviewNow();

		const callOrder: string[] = [];
		const origPurge = trashService.purgeItems.bind(trashService);
		const origStage = trashService.stagePaths.bind(trashService);
		trashService.purgeItems = ((...args: Parameters<typeof origPurge>) => {
			callOrder.push("purge");
			return origPurge(...args);
		}) as typeof trashService.purgeItems;
		trashService.stagePaths = ((...args: Parameters<typeof origStage>) => {
			callOrder.push("stage");
			return origStage(...args);
		}) as typeof trashService.stagePaths;

		let res: ReturnType<CleanerService["applyUnprivilegedTargets"]> | undefined;
		const sub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:order-invariant",
			argvPreview: ["order-invariant"],
			run: async (ctx) => {
				res = cleaner.applyUnprivilegedTargets(
					ctx,
					["downloads_old", "prune_staging_trash"],
					{ previewItems: preview.items },
				);
			},
		});
		expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
		expect(callOrder).toEqual(["purge", "stage"]);
		expect(res?.applied).toEqual(["prune_staging_trash", "downloads_old"]);
	});

	test("leaves post-preview externally staged trash items untouched when applying prune_staging_trash", async () => {
		const f1 = join(sandboxDir, "ext-1.bin");
		const f2 = join(sandboxDir, "ext-2.bin");
		writeFileSync(f1, "1".repeat(1024));
		writeFileSync(f2, "2".repeat(1024));

		seedTestJob("job_ext_1");
		const tr1 = trashService.stagePaths("job_ext_1", "storage", [f1])
			.stagedItems[0];
		expect(tr1).toBeDefined();
		if (!tr1) return;
		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: makeEmptyCaps,
			env,
		});
		const preview = await cleaner.runPreviewNow();

		// External stage after preview snapshot
		seedTestJob("job_ext_2");
		const tr2 = trashService.stagePaths("job_ext_2", "storage", [f2])
			.stagedItems[0];
		expect(tr2).toBeDefined();
		if (!tr2) return;

		const sub = cleaner.startApply(["prune_staging_trash"], {
			expectedHash: preview.previewHash,
			confirmHighFriction: true,
		});
		expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");

		expect(db.listTrashItems(true).find((t) => t.id === tr1.id)?.status).toBe(
			"purged",
		);
		const tr2After = db.listTrashItems(true).find((t) => t.id === tr2.id);
		expect(tr2After?.status).toBe("staged");
		expect(existsSync(tr2After?.stagedPath ?? "")).toBe(true);
	});

	test("fails closed on stale, missing, or non-staged trash IDs without throwing NotFound", async () => {
		const downloadsDir = join(env.homeDir, "Downloads");
		mkdirSync(downloadsDir, { recursive: true });
		const futureEnv: CleanerEnvironment = {
			...env,
			nowMs: () => Date.now() + 95 * 24 * 60 * 60 * 1000,
		};

		// Insert a leftover 'staging' row (not 'staged') and an external 'staged' item tr2
		const stagingId = "tr_leftover_staging";
		seedTestJob("job_staging_leftover");
		db.insertTrashItem({
			id: stagingId,
			jobId: "job_staging_leftover",
			originalPath: join(sandboxDir, "never-promoted.bin"),
			stagedPath: join(env.xdgDataHome, "prune", "trash", stagingId),
			sizeBytes: 512,
			isDir: false,
			status: "staging",
			createdAt: Date.now(),
			expiresAt: 0,
		});

		const extFile = join(sandboxDir, "keep-ext.bin");
		writeFileSync(extFile, "K".repeat(1024));
		seedTestJob("job_keep_ext");
		const tr2 = trashService.stagePaths("job_keep_ext", "storage", [extFile])
			.stagedItems[0];
		expect(tr2).toBeDefined();
		if (!tr2) return;

		const dlFile = join(downloadsDir, "stale-batch-dl.bin");
		writeFileSync(dlFile, "D".repeat(2048));

		const cleaner = new CleanerService({
			supervisor,
			db,
			runner: createMockRunner(),
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: makeEmptyCaps,
			env: futureEnv,
		});
		const preview = await cleaner.runPreviewNow();

		// Preview snapshot must exclude 'staging' row and only include 'staged' tr2
		const trashPreview = preview.items.find(
			(i) => i.id === "prune_staging_trash",
		);
		expect(trashPreview?.candidateTrashIds).toEqual([tr2.id]);

		// Case A: stale/missing + 'staging'-only snapshot in previewItems fails closed without NotFound
		const stalePreviewItems = preview.items.map((item) =>
			item.id === "prune_staging_trash"
				? { ...item, candidateTrashIds: ["tr_missing_id", stagingId] }
				: item,
		);
		let staleRes:
			| ReturnType<CleanerService["applyUnprivilegedTargets"]>
			| undefined;
		const sub = supervisor.submit({
			domain: "cleaner",
			kind: "cleanup_apply",
			lane: "mutation",
			lockScope: "pkg-db",
			dedupeKey: "cleaner:test:stale-staging-noop",
			argvPreview: ["stale-staging-noop"],
			run: async (ctx) => {
				staleRes = cleaner.applyUnprivilegedTargets(
					ctx,
					["downloads_old", "prune_staging_trash"],
					{ previewItems: stalePreviewItems },
				);
			},
		});
		expect((await waitForCleanerJob(db, sub.jobId)).status).toBe("succeeded");
		expect(staleRes?.applied).toEqual(["downloads_old"]);
		expect(staleRes?.applied).not.toContain("prune_staging_trash");
		expect(db.listTrashItems(true).find((t) => t.id === tr2.id)?.status).toBe(
			"staged",
		);
		expect(
			db.listTrashItems(true).find((t) => t.id === stagingId)?.status,
		).toBe("staging");
		expect(
			db.listTrashItems(false).some((t) => t.originalPath === dlFile),
		).toBe(true);
	});
});

const HELPER_SESSION_SCRIPT = resolve(
	process.cwd(),
	"ops/helper/prune-helper-session",
);

async function waitForCleanerJob(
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
	throw new Error(`Timed out waiting for cleaner job ${jobId}`);
}

function makeLiveCleanerCaps(
	overrides: Partial<SystemCapabilities> = {},
): SystemCapabilities {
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
		hasFwupd: false,
		hasPkexec: true,
		hasJournalctl: false,
		hasSensors: false,
		mounts: [],
		excludedMounts: [],
		...overrides,
	};
}

describe("Live Bun <-> prune_helper_core.py cleaner parity", () => {
	let sandbox: TestSandbox;
	let origXdgData: string | undefined;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;
	let trashService: TrashService;
	let env: CleanerEnvironment;

	beforeEach(() => {
		sandbox = createTestSandbox("cleaner-live");
		origXdgData = process.env.XDG_DATA_HOME;
		const homeDir = sandbox.mkdir("home");
		const xdgCacheHome = sandbox.mkdir("home/.cache");
		const xdgDataHome = sandbox.mkdir("home/.local/share");
		process.env.XDG_DATA_HOME = xdgDataHome;

		db = new PruneDatabase(sandbox.resolve("prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
		trashService = new TrashService(db, bus);
		env = {
			homeDir,
			xdgCacheHome,
			xdgDataHome,
			procRoot: sandbox.mkdir("proc"),
			coredumpDir: sandbox.mkdir("var/lib/systemd/coredump"),
			varCacheRoot: sandbox.mkdir("var/cache"),
			nowMs: () => Date.now(),
		};
	});

	afterEach(() => {
		if (origXdgData === undefined) {
			delete process.env.XDG_DATA_HOME;
		} else {
			process.env.XDG_DATA_HOME = origXdgData;
		}
		db.close();
		sandbox.cleanup();
	});

	function createLiveCleaner(caps: SystemCapabilities): CleanerService {
		const transport = createSubprocessTransport(
			() => ["python3", "-u", HELPER_SESSION_SCRIPT],
			sandbox.helperEnv(),
		);
		const priv = new PrivilegeSessionManager(bus, transport);
		priv.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "after-task",
		});
		return new CleanerService({
			supervisor,
			db,
			runner: sandbox.createRunner(),
			privilegeSession: priv,
			trashService,
			getCapabilities: () => caps,
			env,
		});
	}

	test("coredump_clean: preview digest parity deletes regular files and rejects drift", async () => {
		const dump1 = sandbox.writeFile(
			"var/lib/systemd/coredump/core.1001.zst",
			"dump-one",
		);
		const dump2 = sandbox.writeFile(
			"var/lib/systemd/coredump/core.1002.zst",
			"dump-two",
		);
		const keepSubdir = sandbox.mkdir("var/lib/systemd/coredump/keep-subdir");

		const cleaner = createLiveCleaner(makeLiveCleanerCaps());
		const preview1 = await cleaner.runPreviewNow();
		const coredumpItem1 = preview1.items.find((i) => i.id === "coredumps");
		expect(coredumpItem1?.expectedCount).toBe(2);
		expect(coredumpItem1?.previewDigest).toMatch(/^[a-f0-9]{64}$/);

		const sub1 = cleaner.startApply(["coredumps"], {
			expectedHash: preview1.previewHash,
		});
		const job1 = await waitForCleanerJob(db, sub1.jobId);
		expect(job1.status).toBe("succeeded");
		expect(existsSync(dump1)).toBe(false);
		expect(existsSync(dump2)).toBe(false);
		expect(existsSync(keepSubdir)).toBe(true);

		// Drift scenario: new coredump arrives after preview -> PreviewDrifted, zero deletes
		const dump3 = sandbox.writeFile(
			"var/lib/systemd/coredump/core.1003.zst",
			"dump-three",
		);
		const preview2 = await cleaner.runPreviewNow();
		const dump4 = sandbox.writeFile(
			"var/lib/systemd/coredump/core.1004.zst",
			"dump-four",
		);

		const sub2 = cleaner.startApply(["coredumps"], {
			expectedHash: preview2.previewHash,
		});
		const job2 = await waitForCleanerJob(db, sub2.jobId);
		expect(job2.status).toBe("failed");
		expect(job2.errorCode).toBe("PreviewDrifted");
		expect(existsSync(dump3)).toBe(true);
		expect(existsSync(dump4)).toBe(true);
	});

	test("flatpak_unused_system: parity passes expected_runtimes and fails closed on drift", async () => {
		const fixturePath = sandbox.writeFile(
			"fixtures/flatpak-unused.txt",
			"1.\t\truntime/org.gnome.Platform/x86_64/46\n",
		);
		const logPath = sandbox.resolve("flatpak-invocations.log");
		sandbox.writeShim(
			"flatpak",
			[
				"#!/usr/bin/env python3",
				"import sys",
				"args = sys.argv[1:]",
				"if '--unused' in args and '--assumeno' in args:",
				`    with open(${JSON.stringify(fixturePath)}, encoding='utf-8') as f: sys.stdout.write(f.read())`,
				"    raise SystemExit(0)",
				"if args[:3] == ['uninstall', '--system', '-y']:",
				`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write(' '.join(args) + '\\n')`,
				"    raise SystemExit(0)",
				"raise SystemExit(1)",
			].join("\n"),
		);

		const cleaner = createLiveCleaner(
			makeLiveCleanerCaps({ packageManagers: ["flatpak"] }),
		);
		const preview = await cleaner.runPreviewNow();
		const fpItem = preview.items.find((i) => i.id === "flatpak_unused");
		expect(fpItem?.expectedRuntimes).toEqual([
			"runtime/org.gnome.Platform/x86_64/46",
		]);

		const subOk = cleaner.startApply(["flatpak_unused"], {
			expectedHash: preview.previewHash,
		});
		const jobOk = await waitForCleanerJob(db, subOk.jobId);
		expect(jobOk.status).toBe("succeeded");
		expect(readFileSync(logPath, "utf8").trim()).toBe(
			"uninstall --system -y runtime/org.gnome.Platform/x86_64/46",
		);

		// Drift: runtime disappeared before Apply
		const preview2 = await cleaner.runPreviewNow();
		rmSync(logPath, { force: true });
		sandbox.writeFile("fixtures/flatpak-unused.txt", "");
		const subDrift = cleaner.startApply(["flatpak_unused"], {
			expectedHash: preview2.previewHash,
		});
		const jobDrift = await waitForCleanerJob(db, subDrift.jobId);
		expect(jobDrift.status).toBe("failed");
		expect(jobDrift.errorCode).toBe("PreviewDrifted");
		expect(existsSync(logPath)).toBe(false);
	});

	test("pkg_remove_orphans: pacman parity executes subset and rejects drifted orphan list", async () => {
		const fixturePath = sandbox.writeFile(
			"fixtures/pacman-orphans.txt",
			"orphan-a\norphan-b\n",
		);
		const logPath = sandbox.resolve("pacman-orphans.log");
		sandbox.writeShim(
			"pacman",
			[
				"#!/usr/bin/env python3",
				"import sys",
				"args = sys.argv[1:]",
				"if args == ['-Qdtq']:",
				`    with open(${JSON.stringify(fixturePath)}, encoding='utf-8') as f: data = f.read()`,
				"    sys.stdout.write(data)",
				"    raise SystemExit(0 if data.strip() else 1)",
				"if args[:2] == ['-R', '--noconfirm']:",
				`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write(' '.join(args) + '\\n')`,
				"    raise SystemExit(0)",
				"raise SystemExit(1)",
			].join("\n"),
		);

		const cleaner = createLiveCleaner(
			makeLiveCleanerCaps({
				distroId: "arch",
				distroFamily: "arch",
				packageManagers: ["pacman"],
			}),
		);
		const preview = await cleaner.runPreviewNow();
		const orphanItem = preview.items.find((i) => i.id === "pkg_orphans");
		expect(orphanItem?.expectedPackages).toEqual(["orphan-a", "orphan-b"]);

		const subOk = cleaner.startApply(["pkg_orphans"], {
			expectedHash: preview.previewHash,
		});
		const jobOk = await waitForCleanerJob(db, subOk.jobId);
		expect(jobOk.status).toBe("succeeded");
		expect(readFileSync(logPath, "utf8").trim()).toBe(
			"-R --noconfirm orphan-a orphan-b",
		);

		// Drift: one orphan disappeared before Apply
		const preview2 = await cleaner.runPreviewNow();
		rmSync(logPath, { force: true });
		sandbox.writeFile("fixtures/pacman-orphans.txt", "orphan-a\n");
		const subDrift = cleaner.startApply(["pkg_orphans"], {
			expectedHash: preview2.previewHash,
		});
		const jobDrift = await waitForCleanerJob(db, subDrift.jobId);
		expect(jobDrift.status).toBe("failed");
		expect(jobDrift.errorCode).toBe("PreviewDrifted");
		expect(existsSync(logPath)).toBe(false);
	});

	test("pkg_clean_cache & journal_vacuum: scans varCacheRoot and executes shimmed helper commands", async () => {
		const cachedRpm = sandbox.writeFile(
			"var/cache/dnf/cached-pkg.rpm",
			"R".repeat(4096),
		);
		const logPath = sandbox.resolve("cleaner-cmds.log");
		const dnfScript = [
			"#!/usr/bin/env python3",
			"import os, sys",
			"args = sys.argv[1:]",
			"if 'autoremove' in args:",
			"    raise SystemExit(0)",
			"if 'clean' in args:",
			`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write('dnf:' + ' '.join(args) + '\\n')`,
			`    if os.path.exists(${JSON.stringify(cachedRpm)}): os.unlink(${JSON.stringify(cachedRpm)})`,
			"    raise SystemExit(0)",
			"raise SystemExit(1)",
		].join("\n");
		sandbox.writeShim("dnf", dnfScript);
		sandbox.writeShim("dnf5", dnfScript);
		sandbox.writeShim(
			"journalctl",
			[
				"#!/usr/bin/env python3",
				"import sys",
				"args = sys.argv[1:]",
				"if args == ['--disk-usage']:",
				"    print('Archived and active journals take up 48.0M in the file system.')",
				"    raise SystemExit(0)",
				"if any(a.startswith('--vacuum-time=') for a in args):",
				`    with open(${JSON.stringify(logPath)}, 'a', encoding='utf-8') as f: f.write('journalctl:' + ' '.join(args) + '\\n')`,
				"    raise SystemExit(0)",
				"raise SystemExit(1)",
			].join("\n"),
		);

		const cleaner = createLiveCleaner(
			makeLiveCleanerCaps({
				packageManagers: ["dnf"],
				hasJournalctl: true,
			}),
		);
		const preview = await cleaner.runPreviewNow();
		const pkgCache = preview.items.find((i) => i.id === "pkg_cache_old");
		const journal = preview.items.find((i) => i.id === "journal_vacuum");
		expect(pkgCache?.estimatedBytes).toBeGreaterThan(0);
		expect(journal?.estimatedBytes).toBe(48 * 1024 * 1024);

		const sub = cleaner.startApply(["pkg_cache_old", "journal_vacuum"], {
			expectedHash: preview.previewHash,
		});
		const job = await waitForCleanerJob(db, sub.jobId);
		expect(job.status).toBe("succeeded");
		expect(existsSync(cachedRpm)).toBe(false);

		const logged = readFileSync(logPath, "utf8").trim().split("\n");
		expect(logged).toEqual([
			"dnf:clean packages",
			"journalctl:--vacuum-time=7d",
		]);
	});
});
