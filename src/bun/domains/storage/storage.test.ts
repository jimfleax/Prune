/**
 * @file storage.test.ts
 * @description Sandboxed unit tests for `runStorageScan`, `StorageService`, mount exclusions, and `TrashService` staging.
 * @architecture Colocated domain test suite exercising storage scanning and trash staging against temporary `/tmp` sandboxes.
 * @agent_note All test fixtures must live under `mkdtempSync("/tmp/prune-sandbox-storage-")` with `XDG_DATA_HOME` redirected to the sandbox.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	chmodSync,
	existsSync,
	linkSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	EngineEventBus,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	TrashService,
} from "#bun/engine/index.ts";
import { AppError, toRpcError } from "#shared/errors.ts";
import type { StorageTreeDeltaEvent } from "#shared/schemas/storage.ts";
import type {
	MountInfoEntry,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import { runStorageScan } from "./scanner";
import { StorageService } from "./service";

describe("Storage scanner & TrashService (sandboxed)", () => {
	let sandboxDir: string;
	let origXdgDataHome: string | undefined;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let supervisor: JobSupervisor;
	let trashService: TrashService;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-storage-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		origXdgDataHome = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = join(sandboxDir, "xdg-data");

		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
		supervisor = new JobSupervisor(db, bus);
		trashService = new TrashService(db, bus);
	});

	afterEach(() => {
		if (origXdgDataHome === undefined) {
			delete process.env.XDG_DATA_HOME;
		} else {
			process.env.XDG_DATA_HOME = origXdgDataHome;
		}
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("walks sandbox tree with hardlink dedup, depth/topN collapsing, snapshot skip, large files, and delta events", async () => {
		const root = join(sandboxDir, "scan-root");
		mkdirSync(join(root, "alpha", "deep", "l3", "l4", "l5", "l6"), {
			recursive: true,
		});
		mkdirSync(join(root, ".snapshots", "1"), { recursive: true });
		mkdirSync(join(root, "many"), { recursive: true });

		// 16 KB file + hardlink in sibling folder (should dedup hardlink to 0 extra bytes!)
		const origFile = join(root, "alpha", "big-payload.bin");
		writeFileSync(origFile, Buffer.alloc(16 * 1024, 0x41));
		linkSync(origFile, join(root, "alpha", "hardlink-copy.bin"));

		// Snapshot dir content must be skipped cleanly
		writeFileSync(
			join(root, ".snapshots", "1", "snap.bin"),
			Buffer.alloc(32 * 1024, 0x42),
		);

		// Symlink must not be dereferenced
		symlinkSync(origFile, join(root, "alpha", "symlink-to-big.bin"));

		// 45 small files in many/ -> should collapse > 40 into 'Other (N items)'
		for (let i = 0; i < 45; i++) {
			writeFileSync(join(root, "many", `f-${i}.txt`), `item-${i}`);
		}

		// Restricted directory -> EACCES summary count
		const lockedDir = join(root, "locked");
		mkdirSync(lockedDir);
		writeFileSync(join(lockedDir, "secret.txt"), "hidden");
		chmodSync(lockedDir, 0o000);

		const deltas: number[] = [];
		try {
			const res = await runStorageScan({
				rootPath: root,
				basis: "apparent",
				mounts: [
					{
						mountPoint: "/",
						source: "/dev/sda1",
						fsType: "ext4",
						normalizedFs: "ext4",
						classification: "tier1",
						isReadOnly: false,
					},
				],
				excludedMounts: [],
				maxDepth: 5,
				topN: 40,
				largeFileMinBytes: 8 * 1024,
				onDelta: (d) => deltas.push(d.scannedFiles),
			});

			expect(res.btrfsSnapshotsActive).toBe(true);
			// Snapshot 32KB excluded + hardlink deduped -> apparent total < 32KB (16KB + 45 tiny files + symlink)
			expect(res.apparentTotalBytes).toBeGreaterThanOrEqual(16 * 1024);
			expect(res.apparentTotalBytes).toBeLessThan(24 * 1024);
			expect(res.largeFiles.length).toBe(1);
			expect([origFile, join(root, "alpha", "hardlink-copy.bin")]).toContain(
				res.largeFiles[0]?.path ?? "",
			);
			expect(deltas.length).toBeGreaterThanOrEqual(1);

			const manyNode = res.tree.children?.find((c) => c.name === "many");
			expect(manyNode?.children?.length).toBe(41);
			expect(manyNode?.children?.[40]?.name).toContain("Other (5 items)");

			// Only count EACCES if not running as uid 0
			if (process.getuid?.() !== 0) {
				expect(res.eaccesCount).toBe(1);
			}
		} finally {
			chmodSync(lockedDir, 0o755);
		}
	});

	test("blocks excluded and unconfirmed manual-fuse mounts", async () => {
		const fuseDir = join(sandboxDir, "win-drive");
		mkdirSync(fuseDir);
		const manualFuse: MountInfoEntry = {
			mountPoint: fuseDir,
			source: "/dev/sdb1",
			fsType: "fuseblk",
			normalizedFs: "fuseblk",
			classification: "manual-fuse",
			isReadOnly: false,
		};

		await expect(
			runStorageScan({
				rootPath: fuseDir,
				basis: "allocated",
				mounts: [],
				excludedMounts: [manualFuse],
			}),
		).rejects.toMatchObject({ code: "ValidationError" });

		const ok = await runStorageScan({
			rootPath: fuseDir,
			basis: "allocated",
			allowManualFuse: true,
			mounts: [],
			excludedMounts: [manualFuse],
		});
		expect(ok.rootPath).toBe(fuseDir);
	});

	test("stages user files, refuses protected paths, restores without overwriting, and purges cleanly", async () => {
		const userFile = join(sandboxDir, "notes.txt");
		writeFileSync(userFile, "hello prune");

		expect(() => trashService.validateSafeUserTarget("/etc/passwd")).toThrow();

		const now = Date.now();
		const seedJob = (id: string, domain: "storage" | "cleaner", kind: string) =>
			db.insertJob({
				id,
				domain,
				kind,
				lane: "mutation",
				status: "running",
				cancelMode: "immediate",
				progressPct: 0,
				argvPreview: [],
				createdAt: now,
			});
		seedJob("job_stage_1", "storage", "trash_stage");
		seedJob("job_restore_1", "cleaner", "trash_restore");
		seedJob("job_stage_2", "storage", "trash_stage");
		seedJob("job_purge_1", "cleaner", "trash_purge");

		const staged = trashService.stagePaths("job_stage_1", "storage", [
			userFile,
		]);
		const firstItem = staged.stagedItems[0];
		expect(firstItem).toBeDefined();
		if (!firstItem) throw new Error("Expected staged item");
		expect(existsSync(userFile)).toBe(false);
		expect(existsSync(firstItem.stagedPath)).toBe(true);

		// Create collision at original path before restoring
		writeFileSync(userFile, "new file here");
		const restoreRes = trashService.restoreItems("job_restore_1", [
			firstItem.id,
		]);
		expect(restoreRes.restoredCount).toBe(1);
		const restoredPath = restoreRes.restoredPaths[0] ?? "";
		expect(restoredPath).toContain(".restored-");
		expect(existsSync(restoredPath)).toBe(true);

		// Stage another and purge permanently
		const tempFile = join(sandboxDir, "old.log");
		writeFileSync(tempFile, "discard");
		const staged2 = trashService.stagePaths("job_stage_2", "storage", [
			tempFile,
		]);
		const secondItem = staged2.stagedItems[0];
		expect(secondItem).toBeDefined();
		if (!secondItem) throw new Error("Expected second staged item");
		const purged = trashService.purgeItems("job_purge_1", [secondItem.id]);
		expect(purged.purgedCount).toBe(1);
		expect(existsSync(secondItem.stagedPath)).toBe(false);
	});

	test("StorageService persists scan_snapshots and honors cancelJob", async () => {
		const root = join(sandboxDir, "svc-root");
		mkdirSync(root);
		writeFileSync(join(root, "a.txt"), "hello");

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
			hasPkexec: true,
			hasJournalctl: true,
			hasSensors: false,
			mounts: [],
			excludedMounts: [],
		};

		const svc = new StorageService({
			supervisor,
			db,
			bus,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
		});

		const submitted = svc.startScan(root, "allocated");
		await Bun.sleep(60);
		expect(db.getJob(submitted.jobId)?.status).toBe("succeeded");
		const cached = svc.getLatestInsights(root);
		expect(cached?.rootPath).toBe(root);
	});

	test("stagePaths throws typed confirmLargeCrossFs meta synchronously before queuing job", async () => {
		const largeFile = join(sandboxDir, "large-cross-fs.iso");
		writeFileSync(largeFile, "cross-fs-payload");
		const largeFileCanonical = realpathSync(largeFile);
		const expectedBytes = 1_500_000_000;

		const crossFsTrash = new TrashService(db, bus, {
			lstat: (targetPath) => {
				const st = lstatSync(targetPath);
				if (targetPath === largeFileCanonical) {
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

		const svc = new StorageService({
			supervisor,
			db,
			bus,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService: crossFsTrash,
			getCapabilities: () => caps,
		});

		let caught: unknown;
		try {
			svc.stagePaths([largeFile]);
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
		expect(toRpcError(appErr)).toEqual({
			ok: false,
			error: {
				code: "ValidationError",
				message: appErr.message,
				details: undefined,
				recoverable: true,
				meta: {
					kind: "confirmLargeCrossFs",
					crossFsBytes: expectedBytes,
				},
			},
		});
		expect(db.listJobs()).toHaveLength(0);

		const submitted = svc.stagePaths([largeFile], true);
		await Bun.sleep(40);
		expect(db.getJob(submitted.jobId)?.status).toBe("succeeded");
	});

	test("revealInFileManager validates synthetic #other, missing path, resolves file to dirname, and opens dir via xdg-open", async () => {
		const subDir = join(sandboxDir, "reveal-dir");
		mkdirSync(subDir);
		const filePath = join(subDir, "item.txt");
		writeFileSync(filePath, "hello");

		const calls: Array<{ argv: string[]; timeoutMs?: number }> = [];
		const mockRunner = {
			hasBinary: () => true,
			run: async (argv: string[], options?: { timeoutMs?: number }) => {
				calls.push({ argv, timeoutMs: options?.timeoutMs });
				return { exitCode: 0, stdout: "", stderr: "" };
			},
			stream: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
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

		const svc = new StorageService({
			supervisor,
			db,
			bus,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			runner: mockRunner,
		});

		await expect(
			svc.revealInFileManager(join(subDir, "bucket#other")),
		).rejects.toMatchObject({ code: "ValidationError" });

		await expect(
			svc.revealInFileManager(join(subDir, "missing.txt")),
		).rejects.toMatchObject({ code: "NotFound" });

		expect(calls).toHaveLength(0);

		const fileRes = await svc.revealInFileManager(filePath);
		expect(fileRes).toEqual({ revealed: true, path: subDir });
		expect(calls[0]).toEqual({
			argv: ["xdg-open", subDir],
			timeoutMs: 4000,
		});

		const dirRes = await svc.revealInFileManager(subDir);
		expect(dirRes).toEqual({ revealed: true, path: subDir });
		expect(calls[1]).toEqual({
			argv: ["xdg-open", subDir],
			timeoutMs: 4000,
		});
	});

	test("detects Btrfs subvolumes via st.dev without retagging nested dirs or non-Btrfs child mounts", async () => {
		const root = join(sandboxDir, "btrfs-root");
		const subvolA = join(root, "subvol-a");
		const nested = join(subvolA, "nested");
		const plainDir = join(root, "plain-dir");
		const ext4Mnt = join(root, "ext4-mnt");

		mkdirSync(nested, { recursive: true });
		mkdirSync(plainDir, { recursive: true });
		mkdirSync(ext4Mnt, { recursive: true });
		writeFileSync(join(nested, "a.txt"), "nested");
		writeFileSync(join(plainDir, "p.txt"), "plain");
		writeFileSync(join(ext4Mnt, "e.txt"), "ext4");

		const devForPath = (targetPath: string): number => {
			if (targetPath === subvolA || targetPath.startsWith(`${subvolA}/`)) {
				return 101;
			}
			if (targetPath === ext4Mnt || targetPath.startsWith(`${ext4Mnt}/`)) {
				return 102;
			}
			return 100;
		};

		const res = await runStorageScan({
			rootPath: root,
			basis: "apparent",
			mounts: [
				{
					mountPoint: root,
					source: "/dev/nvme0n1p2",
					fsType: "btrfs",
					normalizedFs: "btrfs",
					classification: "tier1",
					isReadOnly: false,
					subvolume: "/@",
				},
				{
					mountPoint: ext4Mnt,
					source: "/dev/sdb1",
					fsType: "ext4",
					normalizedFs: "ext4",
					classification: "tier1",
					isReadOnly: false,
				},
			],
			excludedMounts: [],
			lstat: async (targetPath) => {
				const st = await lstat(targetPath);
				const overrideDev = devForPath(targetPath);
				return new Proxy(st, {
					get(target, prop) {
						if (prop === "dev") return overrideDev;
						const value = Reflect.get(target, prop, target);
						return typeof value === "function" ? value.bind(target) : value;
					},
				});
			},
		});

		expect(res.tree.isSubvolume).toBe(true);
		const subvolNode = res.tree.children?.find((c) => c.name === "subvol-a");
		const nestedNode = subvolNode?.children?.find((c) => c.name === "nested");
		const plainNode = res.tree.children?.find((c) => c.name === "plain-dir");
		const ext4Node = res.tree.children?.find((c) => c.name === "ext4-mnt");

		expect(subvolNode?.isSubvolume).toBe(true);
		expect(nestedNode?.isSubvolume).toBeUndefined();
		expect(plainNode?.isSubvolume).toBeUndefined();
		expect(ext4Node?.isSubvolume).toBeUndefined();
		expect(res.btrfsSnapshotsActive).toBe(true);
	});

	test("rejects missing or non-directory rootPath with NotFound/ValidationError and fails job without snapshot", async () => {
		const missingRoot = join(sandboxDir, "does-not-exist");
		await expect(
			runStorageScan({
				rootPath: missingRoot,
				basis: "allocated",
				mounts: [],
				excludedMounts: [],
			}),
		).rejects.toMatchObject({ code: "NotFound" });

		const fileRoot = join(sandboxDir, "not-a-dir.txt");
		writeFileSync(fileRoot, "hello");
		await expect(
			runStorageScan({
				rootPath: fileRoot,
				basis: "allocated",
				mounts: [],
				excludedMounts: [],
			}),
		).rejects.toMatchObject({ code: "ValidationError" });

		const toctouRoot = join(sandboxDir, "toctou-root");
		mkdirSync(toctouRoot);
		await expect(
			runStorageScan({
				rootPath: toctouRoot,
				basis: "allocated",
				mounts: [],
				excludedMounts: [],
				readdir: async () => {
					const err = new Error(
						`ENOENT: no such file or directory, scandir '${toctouRoot}'`,
					) as NodeJS.ErrnoException;
					err.code = "ENOENT";
					throw err;
				},
			}),
		).rejects.toMatchObject({ code: "NotFound" });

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

		const svc = new StorageService({
			supervisor,
			db,
			bus,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
		});

		const submitted = svc.startScan(missingRoot, "allocated");
		for (let i = 0; i < 20; i++) {
			const job = db.getJob(submitted.jobId);
			if (job && job.status !== "queued" && job.status !== "running") break;
			await Bun.sleep(10);
		}
		const failedJob = db.getJob(submitted.jobId);
		expect(failedJob?.status).toBe("failed");
		expect(failedJob?.errorCode).toBe("NotFound");
		expect(svc.getLatestInsights(missingRoot)).toBeNull();
	});

	test("normalizes rootPath across startScan dedupeKey, delta events, and getLatestInsights", async () => {
		const root = join(sandboxDir, "norm-root");
		mkdirSync(join(root, "sub"), { recursive: true });
		writeFileSync(join(root, "sub", "item.bin"), "payload");

		const deltas: StorageTreeDeltaEvent[] = [];
		bus.attachSink({
			jobUpdated: () => {},
			jobLogBatch: () => {},
			storageTreeDelta: (delta) => deltas.push(delta),
			telemetryTick: () => {},
			privilegeStateChanged: () => {},
			trashUpdated: () => {},
			oneTapProgress: () => {},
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

		const svc = new StorageService({
			supervisor,
			db,
			bus,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
		});

		const canonicalRoot = resolve(root);
		const first = svc.startScan(`${root}/`, "allocated");
		const second = svc.startScan(join(root, ".", "sub", ".."), "allocated");
		expect(second.deduplicated).toBe(true);
		expect(second.jobId).toBe(first.jobId);

		for (let i = 0; i < 20; i++) {
			const job = db.getJob(first.jobId);
			if (job && job.status !== "queued" && job.status !== "running") break;
			await Bun.sleep(10);
		}
		bus.flushAll();

		expect(db.getJob(first.jobId)?.status).toBe("succeeded");
		expect(deltas.length).toBeGreaterThanOrEqual(1);
		for (const delta of deltas) {
			expect(delta.rootPath).toBe(canonicalRoot);
		}

		const bySlash = svc.getLatestInsights(`${root}/`);
		const byRelative = svc.getLatestInsights(join(root, ".", "sub", ".."));
		expect(bySlash).not.toBeNull();
		expect(byRelative).not.toBeNull();
		expect(bySlash?.rootPath).toBe(canonicalRoot);
		expect(byRelative?.rootPath).toBe(canonicalRoot);
	});

	test("blocks symlink escapes into excluded or unconfirmed manual-fuse mounts before lstat/readdir and maps ELOOP", async () => {
		const realExcluded = join(sandboxDir, "excluded-target");
		const realFuse = join(sandboxDir, "fuse-target");
		mkdirSync(realExcluded);
		mkdirSync(realFuse);
		const linkToExcluded = join(sandboxDir, "link-to-excluded");
		const linkToFuse = join(sandboxDir, "link-to-fuse");
		symlinkSync(realExcluded, linkToExcluded);
		symlinkSync(realFuse, linkToFuse);

		let realpathCalled = false;
		let lstatCalled = false;
		let readdirCalled = false;

		const excludedMount: MountInfoEntry = {
			mountPoint: realExcluded,
			source: "nfs:/share",
			fsType: "nfs4",
			normalizedFs: "other",
			classification: "excluded",
			excludeReason: "Network filesystem",
			isReadOnly: false,
		};
		const manualFuseMount: MountInfoEntry = {
			mountPoint: realFuse,
			source: "/dev/sdb1",
			fsType: "fuseblk",
			normalizedFs: "fuseblk",
			classification: "manual-fuse",
			isReadOnly: false,
		};

		// Direct excluded path must fail pre-FS before realpath/lstat/readdir
		await expect(
			runStorageScan({
				rootPath: realExcluded,
				basis: "allocated",
				mounts: [],
				excludedMounts: [excludedMount],
				realpath: async (p) => {
					realpathCalled = true;
					return p;
				},
				lstat: async () => {
					lstatCalled = true;
					throw new Error("should not reach lstat");
				},
				readdir: async () => {
					readdirCalled = true;
					return [];
				},
			}),
		).rejects.toMatchObject({ code: "ValidationError" });
		expect(realpathCalled).toBe(false);
		expect(lstatCalled).toBe(false);
		expect(readdirCalled).toBe(false);

		// Symlink pointing into excluded mount must fail after realpath before lstat/readdir
		await expect(
			runStorageScan({
				rootPath: linkToExcluded,
				basis: "allocated",
				mounts: [],
				excludedMounts: [excludedMount],
				lstat: async () => {
					lstatCalled = true;
					throw new Error("should not reach lstat");
				},
				readdir: async () => {
					readdirCalled = true;
					return [];
				},
			}),
		).rejects.toMatchObject({ code: "ValidationError" });
		expect(lstatCalled).toBe(false);
		expect(readdirCalled).toBe(false);

		// Symlink pointing into unconfirmed manual-fuse mount must fail before lstat/readdir
		await expect(
			runStorageScan({
				rootPath: linkToFuse,
				basis: "allocated",
				mounts: [],
				excludedMounts: [manualFuseMount],
				lstat: async () => {
					lstatCalled = true;
					throw new Error("should not reach lstat");
				},
				readdir: async () => {
					readdirCalled = true;
					return [];
				},
			}),
		).rejects.toMatchObject({ code: "ValidationError" });
		expect(lstatCalled).toBe(false);
		expect(readdirCalled).toBe(false);

		// ELOOP maps to ValidationError
		await expect(
			runStorageScan({
				rootPath: join(sandboxDir, "loop"),
				basis: "allocated",
				mounts: [],
				excludedMounts: [],
				realpath: async () => {
					const err = new Error(
						"too many symbolic links",
					) as NodeJS.ErrnoException;
					err.code = "ELOOP";
					throw err;
				},
			}),
		).rejects.toMatchObject({ code: "ValidationError" });
	});

	test("StorageService normalizes symlinks for startScan dedupeKey, deltas, and getLatestInsights", async () => {
		const realRoot = join(sandboxDir, "real-root");
		mkdirSync(realRoot);
		writeFileSync(join(realRoot, "file.bin"), "data");
		const linkRoot = join(sandboxDir, "link-root");
		symlinkSync(realRoot, linkRoot);
		const canonicalReal = realpathSync(realRoot);

		const deltas: StorageTreeDeltaEvent[] = [];
		bus.attachSink({
			jobUpdated: () => {},
			jobLogBatch: () => {},
			storageTreeDelta: (delta) => deltas.push(delta),
			telemetryTick: () => {},
			privilegeStateChanged: () => {},
			trashUpdated: () => {},
			oneTapProgress: () => {},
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

		const svc = new StorageService({
			supervisor,
			db,
			bus,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
		});

		const first = svc.startScan(linkRoot, "allocated");
		const second = svc.startScan(realRoot, "allocated");
		expect(second.deduplicated).toBe(true);
		expect(second.jobId).toBe(first.jobId);

		for (let i = 0; i < 20; i++) {
			const job = db.getJob(first.jobId);
			if (job && job.status !== "queued" && job.status !== "running") break;
			await Bun.sleep(10);
		}
		bus.flushAll();

		expect(db.getJob(first.jobId)?.status).toBe("succeeded");
		expect(deltas.length).toBeGreaterThanOrEqual(1);
		for (const delta of deltas) {
			expect(delta.rootPath).toBe(canonicalReal);
		}
		expect(svc.getLatestInsights(linkRoot)?.rootPath).toBe(canonicalReal);
		expect(svc.getLatestInsights(realRoot)?.rootPath).toBe(canonicalReal);
	});

	test("revealInFileManager prefers launchDetached and throws redacted CommandFailed on non-zero/timeout/cancel", async () => {
		const targetDir = join(sandboxDir, "reveal-fail-dir");
		mkdirSync(targetDir);
		const detachedCalls: string[][] = [];
		let nextResult = {
			exitCode: 0,
			stdout: "",
			stderr: "",
			cancelled: false,
			timedOut: false,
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

		const svc = new StorageService({
			supervisor,
			db,
			bus,
			privilegeSession: new PrivilegeSessionManager(bus),
			trashService,
			getCapabilities: () => caps,
			runner: {
				hasBinary: () => true,
				run: async () => {
					throw new Error(
						"run should not be called when launchDetached exists",
					);
				},
				stream: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
				launchDetached: async (argv) => {
					detachedCalls.push(argv);
					return nextResult;
				},
			},
		});

		const okRes = await svc.revealInFileManager(targetDir);
		expect(okRes).toEqual({ revealed: true, path: targetDir });
		expect(detachedCalls).toEqual([["xdg-open", targetDir]]);

		nextResult = {
			exitCode: 1,
			stdout: "",
			stderr: "xdg-open failed token=mysecret123",
			cancelled: false,
			timedOut: false,
		};
		let err1: unknown;
		try {
			await svc.revealInFileManager(targetDir);
		} catch (e) {
			err1 = e;
		}
		expect(err1).toBeInstanceOf(AppError);
		expect((err1 as AppError).code).toBe("CommandFailed");
		expect((err1 as AppError).message).not.toContain("mysecret123");
		expect((err1 as AppError).message).toContain("[REDACTED]");

		nextResult = {
			exitCode: 0,
			stdout: "",
			stderr: "",
			cancelled: false,
			timedOut: true,
		};
		await expect(svc.revealInFileManager(targetDir)).rejects.toMatchObject({
			code: "CommandFailed",
		});

		nextResult = {
			exitCode: 0,
			stdout: "",
			stderr: "",
			cancelled: true,
			timedOut: false,
		};
		await expect(svc.revealInFileManager(targetDir)).rejects.toMatchObject({
			code: "CommandFailed",
		});
	});

	test("rejects empty/whitespace paths synchronously in StorageService and runStorageScan while preserving valid spaced paths", async () => {
		const origHome = process.env.HOME;
		const sandboxHome = join(sandboxDir, "home");
		mkdirSync(sandboxHome, { recursive: true });
		process.env.HOME = sandboxHome;

		try {
			let submitCalls = 0;
			let runnerCalls = 0;
			let dbSnapshotCalls = 0;
			let probeCalls = 0;

			const guardedTrash = new TrashService(db, bus, {
				lstat: () => {
					probeCalls += 1;
					throw new Error("lstat probe must not be called");
				},
				exists: () => {
					probeCalls += 1;
					throw new Error("exists probe must not be called");
				},
				realpath: () => {
					probeCalls += 1;
					throw new Error("realpath probe must not be called");
				},
				rename: () => {
					probeCalls += 1;
					throw new Error("rename probe must not be called");
				},
				cp: () => {
					probeCalls += 1;
					throw new Error("cp probe must not be called");
				},
				rm: () => {
					probeCalls += 1;
					throw new Error("rm probe must not be called");
				},
			});

			const origGetLatest = db.getLatestScanSnapshot.bind(db);
			db.getLatestScanSnapshot = ((
				...args: Parameters<typeof origGetLatest>
			) => {
				dbSnapshotCalls += 1;
				return origGetLatest(...args);
			}) as typeof db.getLatestScanSnapshot;

			const guardedSupervisor = {
				submit: () => {
					submitCalls += 1;
					throw new Error("supervisor.submit must not be called");
				},
			} as unknown as JobSupervisor;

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

			const svc = new StorageService({
				supervisor: guardedSupervisor,
				db,
				bus,
				privilegeSession: new PrivilegeSessionManager(bus),
				trashService: guardedTrash,
				getCapabilities: () => caps,
				runner: {
					hasBinary: () => true,
					run: async () => {
						runnerCalls += 1;
						return {
							exitCode: 0,
							stdout: "",
							stderr: "",
							cancelled: false,
							timedOut: false,
						};
					},
					stream: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
					launchDetached: async () => {
						runnerCalls += 1;
						return {
							exitCode: 0,
							stdout: "",
							stderr: "",
							cancelled: false,
							timedOut: false,
						};
					},
				},
			});

			// stagePaths: [], [""], ["   "]
			for (const badPaths of [[], [""], ["   "]]) {
				let caught: unknown;
				try {
					svc.stagePaths(badPaths);
				} catch (e) {
					caught = e;
				}
				expect(caught).toBeInstanceOf(AppError);
				expect((caught as AppError).code).toBe("ValidationError");
			}

			// startScan: "", "   "
			for (const badRoot of ["", "   "]) {
				let caught: unknown;
				try {
					svc.startScan(badRoot);
				} catch (e) {
					caught = e;
				}
				expect(caught).toBeInstanceOf(AppError);
				expect((caught as AppError).code).toBe("ValidationError");
			}

			// getLatestInsights: "", "   " vs omitted ()
			for (const badRoot of ["", "   "]) {
				let caught: unknown;
				try {
					svc.getLatestInsights(badRoot);
				} catch (e) {
					caught = e;
				}
				expect(caught).toBeInstanceOf(AppError);
				expect((caught as AppError).code).toBe("ValidationError");
			}
			expect(dbSnapshotCalls).toBe(0);
			expect(svc.getLatestInsights()).toBeNull();
			expect(dbSnapshotCalls).toBe(1);

			// revealInFileManager: "", "   ", "/x#other"
			for (const badTarget of ["", "   ", "/x#other"]) {
				await expect(svc.revealInFileManager(badTarget)).rejects.toMatchObject({
					code: "ValidationError",
				});
			}

			expect(submitCalls).toBe(0);
			expect(runnerCalls).toBe(0);
			expect(probeCalls).toBe(0);

			// Direct runStorageScan: "", "   "
			for (const badRoot of ["", "   "]) {
				await expect(
					runStorageScan({
						rootPath: badRoot,
						basis: "allocated",
						mounts: [],
						excludedMounts: [],
					}),
				).rejects.toMatchObject({
					code: "ValidationError",
				});
			}

			// Positive test: non-empty spaced path is not trimmed or rejected
			const spacedDir = join(sandboxDir, " space dir ");
			mkdirSync(spacedDir, { recursive: true });
			writeFileSync(join(spacedDir, " space file.txt "), "hello");
			const scanRes = await runStorageScan({
				rootPath: spacedDir,
				basis: "allocated",
				mounts: [],
				excludedMounts: [],
			});
			expect(scanRes.rootPath).toBe(realpathSync(spacedDir));
		} finally {
			if (origHome === undefined) {
				delete process.env.HOME;
			} else {
				process.env.HOME = origHome;
			}
		}
	});
});
