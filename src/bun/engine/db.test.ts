/**
 * @file db.test.ts
 * @description Unit tests for `PruneDatabase` settings persistence, validation, and privilege lease timeout resolution.
 * @architecture Tests `src/bun/engine/db.ts` and `src/shared/schemas/system.ts` inside an isolated `/tmp/prune-sandbox-db-*` directory.
 * @agent_note Run via `bun run test`; always close `db` and clean up `sandboxDir` in `afterEach`.
 */

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AppError } from "#shared/errors.ts";
import {
	isValidSettingValue,
	PRIVILEGE_LEASE_TIMEOUTS,
	SETTINGS_DENSITIES,
	SETTINGS_REDUCED_MOTIONS,
	SETTINGS_THEMES,
	TRASH_AUTO_PURGE_OPTIONS,
	validateSettingsPatch,
} from "#shared/schemas/system.ts";
import { PruneDatabase, resolveTrashRetentionMs } from "./db";
import { EngineEventBus } from "./event-bus";
import {
	type HelperTransport,
	PrivilegeSessionManager,
} from "./privilege-session";

function createReadyMockTransport(): HelperTransport {
	return {
		spawn: async () => {
			const frameHandlers = new Set<(frame: Record<string, unknown>) => void>();
			const exitHandlers = new Set<
				(exitCode: number, stderr: string) => void
			>();
			return {
				sendLine: (line: string) => {
					const req = JSON.parse(line) as { id: string; action: string };
					if (req.action === "ping") {
						queueMicrotask(() => {
							for (const h of frameHandlers) {
								h({
									type: "result",
									id: req.id,
									ok: true,
									data: { pong: true },
								});
							}
						});
					}
				},
				onFrame: (h) => {
					frameHandlers.add(h);
					queueMicrotask(() => h({ type: "ready" }));
				},
				onExit: (h) => exitHandlers.add(h),
				close: () => {
					for (const h of exitHandlers) h(0, "");
				},
			};
		},
	};
}

describe("Settings schema validation & PruneDatabase settings (sandboxed)", () => {
	let sandboxDir: string;
	let dbPath: string;
	let db: PruneDatabase;

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-db-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		dbPath = join(sandboxDir, "prune.db");
		db = new PruneDatabase(dbPath);
	});

	afterEach(() => {
		db.close();
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("exports setting tuples and validates setting keys/values and patches", () => {
		expect(SETTINGS_THEMES).toEqual(["dark", "light"]);
		expect(SETTINGS_DENSITIES).toEqual(["comfortable", "compact"]);
		expect(SETTINGS_REDUCED_MOTIONS).toEqual(["auto", "on", "off"]);
		expect(PRIVILEGE_LEASE_TIMEOUTS).toEqual([
			"after-task",
			"5m",
			"10m",
			"15m",
		]);
		expect(TRASH_AUTO_PURGE_OPTIONS).toEqual(["off", "14d", "30d", "90d"]);

		expect(isValidSettingValue("theme", "light")).toBe(true);
		expect(isValidSettingValue("theme", "neon")).toBe(false);
		expect(isValidSettingValue("snapshotsDefaultOn", false)).toBe(true);
		expect(isValidSettingValue("snapshotsDefaultOn", "true")).toBe(false);
		expect(isValidSettingValue("toString", () => {})).toBe(false);

		expect(validateSettingsPatch(null).ok).toBe(false);
		expect(validateSettingsPatch(["dark"]).ok).toBe(false);
		expect(validateSettingsPatch("dark").ok).toBe(false);
		expect(validateSettingsPatch({ unknownKey: true }).ok).toBe(false);
		expect(validateSettingsPatch({ theme: "invalid" }).ok).toBe(false);

		const withUndefined = validateSettingsPatch({
			theme: undefined,
			density: "compact",
		});
		expect(withUndefined).toEqual({
			ok: true,
			patch: { density: "compact" },
		});
	});

	test("updateSettings rejects invalid patches with ValidationError and skips undefined keys without clobbering", () => {
		db.updateSettings({ theme: "light", keepInTray: true });

		for (const badPatch of [
			null,
			["light"],
			"light",
			{ unknownKey: 123 },
			{ theme: "sepia" },
			{ snapshotsDefaultOn: "yes" },
			{ privilegeLeaseTimeout: "999m" },
			{ trashAutoPurge: "1d" },
			JSON.parse('{"__proto__": {"theme": "dark"}}'),
		]) {
			let caught: unknown;
			try {
				db.updateSettings(badPatch as never);
			} catch (err) {
				caught = err;
			}
			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("ValidationError");
		}

		// Undefined keys must not clobber existing values
		const afterUndefined = db.updateSettings({
			theme: undefined,
			density: "compact",
		});
		expect(afterUndefined.theme).toBe("light");
		expect(afterUndefined.density).toBe("compact");
		expect(db.getSettings().theme).toBe("light");
	});

	test("getSettings falls back to DEFAULT_SETTINGS on corrupt DB rows or prototype keys", () => {
		db.updateSettings({ theme: "light", trashAutoPurge: "30d" });
		db.close();

		const rawDb = new Database(dbPath);
		rawDb
			.query(
				"INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)",
			)
			.run("theme", JSON.stringify("corrupt-theme"), Date.now());
		rawDb
			.query(
				"INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)",
			)
			.run("snapshotsDefaultOn", JSON.stringify("not-a-bool"), Date.now());
		rawDb
			.query(
				"INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)",
			)
			.run("toString", JSON.stringify("evil"), Date.now());
		rawDb
			.query(
				"INSERT OR REPLACE INTO settings (key, value_json, updated_at) VALUES (?, ?, ?)",
			)
			.run("reducedMotion", "{broken-json", Date.now());
		rawDb.close();

		db = new PruneDatabase(dbPath);
		const settings = db.getSettings();
		expect(settings.theme).toBe("dark");
		expect(settings.snapshotsDefaultOn).toBe(true);
		expect(settings.reducedMotion).toBe("auto");
		expect(settings.trashAutoPurge).toBe("30d");
	});

	test("resolveTrashRetentionMs returns null safely on unknown values", () => {
		expect(resolveTrashRetentionMs("off")).toBeNull();
		expect(resolveTrashRetentionMs("14d")).toBe(14 * 86_400_000);
		expect(resolveTrashRetentionMs("bogus" as never)).toBeNull();
	});

	test("PrivilegeSessionManager falls back to 10m leaseTimeout when configured with invalid value", async () => {
		const bus = new EngineEventBus();
		const manager = new PrivilegeSessionManager(
			bus,
			createReadyMockTransport(),
		);
		manager.configure({
			helperInstalled: true,
			helperPath: "/usr/lib/prune/prune-helper-session",
			polkitAgentDetected: true,
			leaseTimeout: "corrupt-timeout" as never,
		});

		await manager.execute("session", { action: "ping" });
		const status = manager.getStatus();
		expect(status.state).toBe("unlocked");
		expect(status.remainingMs).not.toBeNull();
		// 10m = 600_000ms
		expect(status.remainingMs ?? 0).toBeGreaterThan(590_000);
		expect(status.remainingMs ?? 0).toBeLessThanOrEqual(600_000);
		await manager.lock({ force: true });
	});
});

describe("PruneDatabase created_at tie-breaking (sandboxed)", () => {
	let sandboxDir: string;
	let dbPath: string;
	let db: PruneDatabase | null;

	const now = 1_700_000_000_000;

	const makeJob = (
		id: string,
		createdAt: number,
		status: "succeeded" | "queued" = "succeeded",
	) => ({
		id,
		domain: "cleaner" as const,
		kind: "clean",
		lane: "mutation" as const,
		status,
		cancelMode: "immediate" as const,
		progressPct: 100,
		argvPreview: [],
		createdAt,
	});

	beforeEach(() => {
		sandboxDir = mkdtempSync("/tmp/prune-sandbox-db-");
		writeFileSync(
			join(sandboxDir, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		dbPath = join(sandboxDir, "prune.db");
		db = new PruneDatabase(dbPath);
	});

	afterEach(() => {
		db?.close();
		db = null;
		rmSync(sandboxDir, { recursive: true, force: true });
	});

	test("getLatestScanSnapshot, getCachedOverview, and getLatestOneTapReport return newest rowid on identical created_at ms", () => {
		if (!db) throw new Error("db not initialized");
		for (const seq of [1, 2, 3]) {
			db.saveScanSnapshot(
				"cleaner-preview",
				"/home/user",
				{ seq },
				0,
				0,
				0,
				now,
			);
			db.saveScanSnapshot("smart-scan", "system", { seq }, 0, 0, 0, now);
			db.saveScanSnapshot("one-tap-report", "system", { seq }, 0, 0, 0, now);
		}

		expect(
			db.getLatestScanSnapshot<{ seq: number }>(
				"cleaner-preview",
				"/home/user",
			),
		).toEqual({ seq: 3 });
		expect(db.getCachedOverview() as unknown as { seq: number }).toEqual({
			seq: 3,
		});
		expect(db.getLatestOneTapReport() as unknown as { seq: number }).toEqual({
			seq: 3,
		});
	});

	test("pruneRetention keeps newest 5 same-ms cleaner-preview snapshots and both updates-summary rows", () => {
		if (!db) throw new Error("db not initialized");
		for (let seq = 1; seq <= 7; seq++) {
			db.saveScanSnapshot(
				"cleaner-preview",
				"/tmp/root",
				{ seq },
				0,
				0,
				0,
				now,
			);
		}
		for (let seq = 1; seq <= 2; seq++) {
			db.saveScanSnapshot("updates-summary", "system", { seq }, 0, 0, 0, now);
		}

		db.pruneRetention(now);
		db.close();
		db = null;

		const rawDb = new Database(dbPath);
		const cleanerRows = rawDb
			.query(
				"SELECT payload_json FROM scan_snapshots WHERE kind = ? AND root_path = ? ORDER BY rowid ASC",
			)
			.all("cleaner-preview", "/tmp/root") as Array<{ payload_json: string }>;
		const updateRows = rawDb
			.query(
				"SELECT payload_json FROM scan_snapshots WHERE kind = ? AND root_path = ? ORDER BY rowid ASC",
			)
			.all("updates-summary", "system") as Array<{ payload_json: string }>;
		rawDb.close();

		expect(cleanerRows.map((r) => JSON.parse(r.payload_json))).toEqual([
			{ seq: 3 },
			{ seq: 4 },
			{ seq: 5 },
			{ seq: 6 },
			{ seq: 7 },
		]);
		expect(updateRows.map((r) => JSON.parse(r.payload_json))).toEqual([
			{ seq: 1 },
			{ seq: 2 },
		]);
	});

	test("listJobs and getActionHistory return newest 3 on identical created_at ms with non-monotonic IDs", () => {
		if (!db) throw new Error("db not initialized");
		const ids = ["job_z", "job_m", "job_a", "job_b", "job_y"];
		for (const id of ids) {
			db.insertJob(makeJob(id, now));
			db.recordActionHistory({
				id: `act_${id}`,
				jobId: id,
				domain: "cleaner",
				actionType: "clean",
				summary: `Action ${id}`,
				bytesDelta: 100,
				rollbackRef: null,
				inspector: { accountingBasis: "apparent", timestamp: now },
				status: "succeeded",
				createdAt: now,
			});
		}

		expect(db.listJobs(3).map((j) => j.id)).toEqual([
			"job_y",
			"job_b",
			"job_a",
		]);
		expect(db.getActionHistory(3).map((a) => a.id)).toEqual([
			"act_job_y",
			"act_job_b",
			"act_job_a",
		]);
	});

	test("listTrashItems(false) and listTrashItems(true) return newest-first on identical created_at ms", () => {
		if (!db) throw new Error("db not initialized");
		db.insertJob(makeJob("job_parent", now));

		const items: Array<{
			id: string;
			status: "staging" | "staged" | "purged" | "restored";
		}> = [
			{ id: "trash_z", status: "staging" },
			{ id: "trash_m", status: "purged" },
			{ id: "trash_a", status: "staged" },
			{ id: "trash_b", status: "restored" },
			{ id: "trash_y", status: "staged" },
		];
		for (const item of items) {
			db.insertTrashItem({
				id: item.id,
				jobId: "job_parent",
				originalPath: `/tmp/${item.id}`,
				stagedPath: `/tmp/staged/${item.id}`,
				sizeBytes: 64,
				isDir: false,
				status: item.status,
				createdAt: now,
				expiresAt: now + 86_400_000,
			});
		}

		expect(db.listTrashItems(false).map((t) => t.id)).toEqual([
			"trash_y",
			"trash_a",
			"trash_z",
		]);
		expect(db.listTrashItems(true).map((t) => t.id)).toEqual([
			"trash_y",
			"trash_b",
			"trash_a",
			"trash_m",
			"trash_z",
		]);
	});

	test("pruneRetention deletes oldest same-ms terminal jobs beyond 500-row cap", () => {
		if (!db) throw new Error("db not initialized");
		const oldTs = now - 91 * 86_400_000;
		for (let i = 1; i <= 502; i++) {
			const id = `job_${String(i).padStart(3, "0")}`;
			db.insertJob(makeJob(id, oldTs, "succeeded"));
		}

		db.pruneRetention(now);

		expect(db.getJob("job_001")).toBeNull();
		expect(db.getJob("job_002")).toBeNull();
		expect(db.getJob("job_003")).not.toBeNull();
		expect(db.getJob("job_502")).not.toBeNull();
		expect(db.listJobs(5).map((j) => j.id)).toEqual([
			"job_502",
			"job_501",
			"job_500",
			"job_499",
			"job_498",
		]);
	});
});
