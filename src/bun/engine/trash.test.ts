import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { AppError } from "#shared/errors.ts";
import { PruneDatabase } from "./db";
import { EngineEventBus } from "./event-bus";
import { TrashService, type TrashStatLike } from "./trash";

function makeFileStat(dev = 1, ino = 100, size = 128): TrashStatLike {
	return {
		dev,
		ino,
		mode: 0o100644,
		blocks: 1,
		size,
		isSymbolicLink: () => false,
		isDirectory: () => false,
	};
}

function makeDirStat(dev = 1, ino = 10): TrashStatLike {
	return {
		dev,
		ino,
		mode: 0o040755,
		blocks: 1,
		size: 4096,
		isSymbolicLink: () => false,
		isDirectory: () => true,
	};
}

describe("TrashService canonicalization, OSTree protection, and restore collision handling", () => {
	let sandboxDir: string;
	let db: PruneDatabase;
	let bus: EngineEventBus;
	let origHome: string | undefined;
	let origXdgDataHome: string | undefined;

	beforeEach(() => {
		origHome = process.env.HOME;
		origXdgDataHome = process.env.XDG_DATA_HOME;
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-trash-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		process.env.XDG_DATA_HOME = join(sandboxDir, "xdg-data");
		db = new PruneDatabase(join(sandboxDir, "prune.db"));
		bus = new EngineEventBus();
	});

	afterEach(() => {
		db.close();
		if (origHome === undefined) {
			delete process.env.HOME;
		} else {
			process.env.HOME = origHome;
		}
		if (origXdgDataHome === undefined) {
			delete process.env.XDG_DATA_HOME;
		} else {
			process.env.XDG_DATA_HOME = origXdgDataHome;
		}
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("allows /var/home/<user> targets on OSTree while blocking /var/home, other /var subtrees, and canonical protected dotfiles", () => {
		process.env.HOME = "/home/alice";
		const trashRoot = join(sandboxDir, "xdg-data", "prune", "trash");
		const targetFile = "/var/home/alice/Downloads/archive.tar.gz";
		const symlinkedTarget = "/home/alice/Downloads/archive.tar.gz";
		const dotfileViaCanonical = "/var/home/alice/.ssh/id_ed25519";

		const existingDirs = new Set([
			"/",
			"/home",
			"/home/alice",
			"/home/alice/Downloads",
			"/var",
			"/var/home",
			"/var/home/alice",
			"/var/home/alice/Downloads",
			"/var/home/alice/.ssh",
			"/var/log",
		]);

		const mapRealpath = (p: string): string => {
			if (p === "/home") return "/var/home";
			if (p.startsWith("/home/")) {
				return `/var/home/${p.slice("/home/".length)}`;
			}
			if (p.startsWith(sandboxDir)) {
				return existsSync(p) ? realpathSync(p) : p;
			}
			return p;
		};

		const trashService = new TrashService(db, bus, {
			exists: (p) =>
				existingDirs.has(p) ||
				p === targetFile ||
				p === symlinkedTarget ||
				p === dotfileViaCanonical ||
				existsSync(p),
			realpath: mapRealpath,
			lstat: (p) => {
				if (p === trashRoot) return makeDirStat();
				if (p === targetFile) return makeFileStat(1, 202, 4096);
				throw Object.assign(new Error(`ENOENT: ${p}`), { code: "ENOENT" });
			},
		});

		const validatedCanonical = trashService.validateSafeUserTarget(targetFile);
		expect(validatedCanonical.canonicalPath).toBe(targetFile);
		expect(validatedCanonical.bytes).toBe(512);

		const validatedSymlinkHome =
			trashService.validateSafeUserTarget(symlinkedTarget);
		expect(validatedSymlinkHome.canonicalPath).toBe(targetFile);

		// /var/home itself and /var/log/* must still be rejected
		expect(() => trashService.validateSafeUserTarget("/var/home")).toThrow(
			AppError,
		);
		expect(() =>
			trashService.validateSafeUserTarget("/var/log/messages"),
		).toThrow(AppError);

		// Canonicalized userHome catches /var/home/alice/.ssh/* even when HOME=/home/alice
		expect(() =>
			trashService.validateSafeUserTarget(dotfileViaCanonical),
		).toThrow(AppError);
	});

	test("canonicalizes symlinked parent, preserves leaf symlink, and maps ENOENT/ENOTDIR/ELOOP from realpath", () => {
		const realParent = join(sandboxDir, "real-parent");
		const linkParent = join(sandboxDir, "link-parent");
		mkdirSync(realParent, { recursive: true });
		symlinkSync(realParent, linkParent);

		const realTarget = join(realParent, "payload.txt");
		writeFileSync(realTarget, "hello");
		const leafSymlink = join(realParent, "leaf-link");
		symlinkSync(realTarget, leafSymlink);

		const trashService = new TrashService(db, bus);
		const result = trashService.validateSafeUserTarget(
			join(linkParent, "leaf-link"),
		);

		expect(result.canonicalPath).toBe(
			join(realpathSync(realParent), "leaf-link"),
		);
		expect(result.isDir).toBe(false);
		expect(lstatSync(result.canonicalPath).isSymbolicLink()).toBe(true);

		// Parent realpath ENOENT / ENOTDIR -> AppError("NotFound"), ELOOP -> AppError("ValidationError")
		const missingParentTarget = join(sandboxDir, "vanished-parent", "file.txt");
		const enoentService = new TrashService(db, bus, {
			exists: (p) => p === join(sandboxDir, "vanished-parent") || existsSync(p),
			realpath: () => {
				throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
			},
		});
		let caughtEnoent: unknown;
		try {
			enoentService.validateSafeUserTarget(missingParentTarget);
		} catch (err) {
			caughtEnoent = err;
		}
		expect(caughtEnoent).toBeInstanceOf(AppError);
		expect((caughtEnoent as AppError).code).toBe("NotFound");

		const enotdirService = new TrashService(db, bus, {
			exists: () => true,
			realpath: () => {
				throw Object.assign(new Error("ENOTDIR"), { code: "ENOTDIR" });
			},
		});
		let caughtEnotdir: unknown;
		try {
			enotdirService.validateSafeUserTarget(missingParentTarget);
		} catch (err) {
			caughtEnotdir = err;
		}
		expect(caughtEnotdir).toBeInstanceOf(AppError);
		expect((caughtEnotdir as AppError).code).toBe("NotFound");

		const eloopService = new TrashService(db, bus, {
			exists: () => true,
			realpath: () => {
				throw Object.assign(new Error("ELOOP"), { code: "ELOOP" });
			},
		});
		let caughtEloop: unknown;
		try {
			eloopService.validateSafeUserTarget(missingParentTarget);
		} catch (err) {
			caughtEloop = err;
		}
		expect(caughtEloop).toBeInstanceOf(AppError);
		expect((caughtEloop as AppError).code).toBe("ValidationError");
	});

	test("canonicalizes non-existent root tails via ancestor walk to block protected user/trash roots", () => {
		const realRoot = join(sandboxDir, "real-root");
		const linkRoot = join(sandboxDir, "link-root");
		mkdirSync(join(realRoot, "home", ".config"), { recursive: true });
		symlinkSync(realRoot, linkRoot);

		// Intentionally do NOT create linkRoot/xdg/Trash on disk so canonicalizePath must walk up
		process.env.HOME = join(linkRoot, "home");
		process.env.XDG_DATA_HOME = join(linkRoot, "xdg");

		const configFile = join(realRoot, "home", ".config", "settings.json");
		writeFileSync(configFile, "{}");

		const trashService = new TrashService(db, bus);
		expect(() => trashService.validateSafeUserTarget(configFile)).toThrow(
			AppError,
		);

		// Also verify non-existent xdgTrash root canonicalizes through linkRoot -> realRoot
		const xdgTrashCandidateParent = join(realRoot, "xdg", "Trash", "files");
		mkdirSync(xdgTrashCandidateParent, { recursive: true });
		const xdgTrashCandidate = join(xdgTrashCandidateParent, "staged.txt");
		writeFileSync(xdgTrashCandidate, "x");
		expect(() =>
			trashService.validateSafeUserTarget(xdgTrashCandidate),
		).toThrow(AppError);
	});

	test("restoreItems strips trailing dot, avoids same-second batch collisions (-2, -3), and records per-item and latest timestamps", () => {
		const origFile = join(sandboxDir, "report.txt");
		writeFileSync(origFile, "current-live-copy");

		const stagedDir = join(sandboxDir, "xdg-data", "prune", "trash");
		mkdirSync(stagedDir, { recursive: true });
		const staged1 = join(stagedDir, "tr_col_1__report.txt");
		const staged2 = join(stagedDir, "tr_col_2__report.txt");
		const staged3 = join(stagedDir, "tr_col_3__report.txt");
		writeFileSync(staged1, "version-1");
		writeFileSync(staged2, "version-2");
		writeFileSync(staged3, "version-3");

		const t0 = 1_700_000_000_000; // 2023-11-14T22:13:20.000Z -> 20231114221320
		db.insertJob({
			id: "job_restore_collision",
			domain: "cleaner",
			kind: "trash_restore",
			lane: "mutation",
			status: "running",
			cancelMode: "immediate",
			progressPct: 0,
			argvPreview: [],
			createdAt: t0,
		});

		for (const [id, stagedPath, createdAt] of [
			["tr_col_1", staged1, t0 - 3000],
			["tr_col_2", staged2, t0 - 2000],
			["tr_col_3", staged3, t0 - 1000],
		] as const) {
			db.insertTrashItem({
				id,
				jobId: "job_restore_collision",
				originalPath: origFile,
				stagedPath,
				sizeBytes: 9,
				isDir: false,
				status: "staged",
				createdAt,
				expiresAt: 0,
			});
		}

		// Two items in the same UTC second, third item 5 seconds later? No, keep all 3 in same second
		// with increasing ms so itemNow differs per item and triggers -2 and -3 suffixes!
		const timestamps = [t0 + 100, t0 + 200, t0 + 300];
		let tick = 0;
		const trashService = new TrashService(db, bus, {
			now: () => {
				const val = timestamps[tick] ?? timestamps[timestamps.length - 1] ?? t0;
				tick += 1;
				return val;
			},
		});

		const result = trashService.restoreItems("job_restore_collision", [
			"tr_col_1",
			"tr_col_2",
			"tr_col_3",
		]);

		const expected1 = `${origFile}.restored-20231114221320`;
		const expected2 = `${origFile}.restored-20231114221320-2`;
		const expected3 = `${origFile}.restored-20231114221320-3`;

		expect(result.restoredCount).toBe(3);
		expect(result.restoredPaths).toEqual([expected1, expected2, expected3]);
		expect(readFileSync(origFile, "utf8")).toBe("current-live-copy");
		expect(readFileSync(expected1, "utf8")).toBe("version-3");
		expect(readFileSync(expected2, "utf8")).toBe("version-2");
		expect(readFileSync(expected3, "utf8")).toBe("version-1");

		const rowsById = new Map(db.listTrashItems(true).map((r) => [r.id, r]));
		expect(rowsById.get("tr_col_3")?.resolvedAt).toBe(t0 + 100);
		expect(rowsById.get("tr_col_2")?.resolvedAt).toBe(t0 + 200);
		expect(rowsById.get("tr_col_1")?.resolvedAt).toBe(t0 + 300);

		const history = db.getActionHistory(10)[0];
		expect(history?.actionType).toBe("trash_restore");
		expect(history?.createdAt).toBe(t0 + 300);
		expect(history?.inspector.timestamp).toBe(t0 + 300);
		expect(history?.inspector.paths).toEqual([expected1, expected2, expected3]);

		// Also verify in-memory reservedDests deduplicates even when exists() reports false for destinations
		const memOrig = join(sandboxDir, "mem.txt");
		db.insertTrashItem({
			id: "tr_mem_1",
			jobId: "job_restore_collision",
			originalPath: memOrig,
			stagedPath: join(stagedDir, "tr_mem_1__mem.txt"),
			sizeBytes: 1,
			isDir: false,
			status: "staged",
			createdAt: t0 - 200,
			expiresAt: 0,
		});
		db.insertTrashItem({
			id: "tr_mem_2",
			jobId: "job_restore_collision",
			originalPath: memOrig,
			stagedPath: join(stagedDir, "tr_mem_2__mem.txt"),
			sizeBytes: 1,
			isDir: false,
			status: "staged",
			createdAt: t0 - 100,
			expiresAt: 0,
		});
		const memService = new TrashService(db, bus, {
			now: () => t0,
			exists: (p) => p.startsWith(stagedDir),
			rename: () => {},
		});
		const memResult = memService.restoreItems("job_restore_collision", [
			"tr_mem_1",
			"tr_mem_2",
		]);
		expect(memResult.restoredPaths).toEqual([
			memOrig,
			`${memOrig}.restored-20231114221320`,
		]);
	});
});
