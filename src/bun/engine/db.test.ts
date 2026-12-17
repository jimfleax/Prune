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
