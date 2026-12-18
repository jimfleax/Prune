/**
 * @file db.ts
 * @description SQLite persistence layer (`PruneDatabase`) managing schema migrations, settings, jobs, logs, trash, action history, and telemetry.
 * @architecture Core stateful engine in `src/bun/engine/` using `bun:sqlite` with WAL mode, foreign keys, and `0600` file permissions.
 * @agent_note Never import `domains/` here; domain slices must access `PruneDatabase` through `src/bun/engine/index.ts`.
 */

import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { AppError } from "#shared/errors.ts";
import type {
	OneTapOptimizeReport,
	OverviewSummary,
} from "#shared/schemas/overview.ts";
import {
	type ActionHistoryDto,
	type DatabaseMaintenanceStats,
	type DomainId,
	type InspectorMetadata,
	isValidSettingValue,
	type JobLockScope,
	type JobLogEntry,
	type JobPhase,
	type JobRecord,
	type SettingsDto,
	type TrashItemDto,
	type TrashItemStatus,
	validateSettingsPatch,
} from "#shared/schemas/system.ts";
import type { TelemetrySnapshot } from "#shared/schemas/telemetry.ts";
import { redactSensitiveText } from "../platform/logger";
import migration0001 from "./migrations/0001_initial.sql" with { type: "text" };
import migration0002 from "./migrations/0002_prd2_alignment.sql" with {
	type: "text",
};
import migration0003 from "./migrations/0003_telemetry_history_fields.sql" with {
	type: "text",
};

const DEFAULT_SETTINGS: SettingsDto = {
	theme: "dark",
	density: "comfortable",
	reducedMotion: "auto",
	privilegeLeaseTimeout: "10m",
	snapshotsDefaultOn: true,
	trashAutoPurge: "off",
	keepInTray: false,
};

const MIGRATIONS: Array<{ version: string; sql: string }> = [
	{
		version: "0001_initial",
		sql: migration0001,
	},
	{
		version: "0002_prd2_alignment",
		sql: migration0002,
	},
	{
		version: "0003_telemetry_history_fields",
		sql: migration0003,
	},
];

const DAY_MS = 86_400_000;
const ORDER_BY_CREATED_DESC = "ORDER BY created_at DESC, rowid DESC";

const TRASH_RETENTION_MS: Record<SettingsDto["trashAutoPurge"], number | null> =
	{
		off: null,
		"14d": 14 * DAY_MS,
		"30d": 30 * DAY_MS,
		"90d": 90 * DAY_MS,
	};

/**
 * Resolves the configured trash auto-purge retention window in milliseconds, or `null` when disabled.
 * @param setting - `trashAutoPurge` setting value.
 * @returns Retention duration in milliseconds, or `null` if `"off"`.
 */
export function resolveTrashRetentionMs(
	setting: SettingsDto["trashAutoPurge"],
): number | null {
	return Object.hasOwn(TRASH_RETENTION_MS, setting)
		? (TRASH_RETENTION_MS[setting] ?? null)
		: null;
}

/**
 * Resolves the XDG data directory for Prune's SQLite database and runtime state.
 * @returns Absolute path to the Prune data directory.
 */
export function resolvePruneDataDir(): string {
	const xdgData = process.env.XDG_DATA_HOME?.trim();
	const base =
		xdgData && xdgData.length > 0
			? xdgData
			: join(homedir(), ".local", "share");
	return join(base, "prune");
}

function resolvePruneDbPath(): string {
	return join(resolvePruneDataDir(), "prune.db");
}

function safeChmod(path: string, mode: number): void {
	try {
		if (existsSync(path)) {
			chmodSync(path, mode);
		}
	} catch {
		// Best-effort permission hardening.
	}
}

export class PruneDatabase {
	private readonly db: Database;
	readonly dbPath: string;
	private closed = false;

	constructor(dbPath: string = resolvePruneDbPath()) {
		this.dbPath = dbPath;
		const dir = dirname(dbPath);
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		safeChmod(dir, 0o700);

		const isNewDb = !existsSync(dbPath);
		this.db = new Database(dbPath, { create: true });

		// auto_vacuum must be configured before any tables or WAL state exist.
		if (isNewDb) {
			this.db.exec("PRAGMA auto_vacuum = INCREMENTAL;");
		}
		this.db.exec("PRAGMA journal_mode = WAL;");
		this.db.exec("PRAGMA synchronous = NORMAL;");
		this.db.exec("PRAGMA foreign_keys = ON;");
		this.db.exec("PRAGMA busy_timeout = 5000;");

		safeChmod(dbPath, 0o600);
		this.runMigrations();
		safeChmod(`${dbPath}-wal`, 0o600);
		safeChmod(`${dbPath}-shm`, 0o600);
	}

	private runMigrations(): void {
		this.db.exec(`
			CREATE TABLE IF NOT EXISTS schema_migrations (
				version TEXT PRIMARY KEY,
				applied_at INTEGER NOT NULL,
				checksum TEXT NOT NULL
			);
		`);

		const applied = new Set(
			(
				this.db.query("SELECT version FROM schema_migrations").all() as Array<{
					version: string;
				}>
			).map((r) => r.version),
		);

		for (const migration of MIGRATIONS) {
			if (applied.has(migration.version)) continue;
			const sql = migration.sql;
			const checksum = Bun.hash(sql).toString(16);
			const now = Date.now();
			const tx = this.db.transaction(() => {
				this.db.exec(sql);
				this.db
					.query(
						"INSERT INTO schema_migrations (version, applied_at, checksum) VALUES (?, ?, ?)",
					)
					.run(migration.version, now, checksum);
			});
			tx();
		}
	}

	getPragmaState(): {
		journalMode: string;
		autoVacuum: number;
		foreignKeys: boolean;
	} {
		const jm = this.db.query("PRAGMA journal_mode;").get() as {
			journal_mode: string;
		} | null;
		const av = this.db.query("PRAGMA auto_vacuum;").get() as {
			auto_vacuum: number;
		} | null;
		const fk = this.db.query("PRAGMA foreign_keys;").get() as {
			foreign_keys: number;
		} | null;
		return {
			journalMode: jm?.journal_mode ?? "",
			autoVacuum: av?.auto_vacuum ?? 0,
			foreignKeys: fk?.foreign_keys === 1,
		};
	}

	getSettings(): SettingsDto {
		const rows = this.db
			.query("SELECT key, value_json FROM settings")
			.all() as Array<{ key: string; value_json: string }>;
		const merged: SettingsDto = { ...DEFAULT_SETTINGS };
		for (const row of rows) {
			try {
				const parsed: unknown = JSON.parse(row.value_json);
				if (
					Object.hasOwn(merged, row.key) &&
					isValidSettingValue(row.key, parsed)
				) {
					(merged as unknown as Record<string, unknown>)[row.key] = parsed;
				}
			} catch {
				// Ignore malformed setting row.
			}
		}
		return merged;
	}

	updateSettings(patch: Partial<SettingsDto>): SettingsDto {
		const validation = validateSettingsPatch(patch);
		if (!validation.ok) {
			throw new AppError("ValidationError", validation.message);
		}
		const cleanPatch = validation.patch;
		const current = this.getSettings();
		const next: SettingsDto = { ...current, ...cleanPatch };
		const now = Date.now();
		const stmt = this.db.query(
			"INSERT INTO settings (key, value_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at",
		);
		const tx = this.db.transaction(() => {
			for (const [key, value] of Object.entries(next)) {
				stmt.run(key, JSON.stringify(value), now);
			}
			if (cleanPatch.trashAutoPurge !== undefined) {
				const retentionMs = resolveTrashRetentionMs(next.trashAutoPurge);
				this.db
					.query(
						`UPDATE trash_items
						 SET expires_at = CASE WHEN ? IS NULL THEN 0 ELSE created_at + ? END
						 WHERE status IN ('staging', 'copied', 'staged')`,
					)
					.run(retentionMs, retentionMs);
			}
		});
		tx();
		return next;
	}

	listJobs(limit = 50): JobRecord[] {
		const rows = this.db
			.query(
				`SELECT id, domain, kind, lane, lock_scope, status, cancel_mode, dedupe_key, progress_pct, phase, argv_preview_json, error_code, error_message, created_at, started_at, finished_at FROM jobs ${ORDER_BY_CREATED_DESC} LIMIT ?`,
			)
			.all(limit) as JobRow[];

		return rows.map(mapJobRow);
	}

	insertJob(job: JobRecord & { ownerPid?: number | null }): void {
		const cleanErrorMessage = job.errorMessage
			? redactSensitiveText(job.errorMessage)
			: null;
		this.db
			.query(
				`INSERT INTO jobs (
					id, domain, kind, lane, lock_scope, status, cancel_mode, dedupe_key,
					progress_pct, phase, argv_preview_json, error_code, error_message,
					created_at, started_at, finished_at, owner_pid
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				job.id,
				job.domain,
				job.kind,
				job.lane,
				job.lockScope ?? "none",
				job.status,
				job.cancelMode,
				job.dedupeKey ?? null,
				job.progressPct,
				job.phase ?? null,
				JSON.stringify(job.argvPreview ?? []),
				job.errorCode ?? null,
				cleanErrorMessage,
				job.createdAt,
				job.startedAt ?? null,
				job.finishedAt ?? null,
				job.ownerPid ?? null,
			);
	}

	updateJobState(patch: {
		id: string;
		status: JobRecord["status"];
		cancelMode: JobRecord["cancelMode"];
		progressPct: number;
		phase?: JobPhase | null;
		errorCode?: string | null;
		errorMessage?: string | null;
		startedAt?: number | null;
		finishedAt?: number | null;
	}): void {
		const cleanErrorMessage = patch.errorMessage
			? redactSensitiveText(patch.errorMessage)
			: null;
		this.db
			.query(
				`UPDATE jobs
				 SET status = ?, cancel_mode = ?, progress_pct = ?, phase = ?, error_code = ?, error_message = ?, started_at = ?, finished_at = ?
				 WHERE id = ?`,
			)
			.run(
				patch.status,
				patch.cancelMode,
				patch.progressPct,
				patch.phase ?? null,
				patch.errorCode ?? null,
				cleanErrorMessage,
				patch.startedAt ?? null,
				patch.finishedAt ?? null,
				patch.id,
			);
	}

	updateJobProgress(jobId: string, progressPct: number): void {
		const clamped = Math.max(0, Math.min(100, Math.round(progressPct)));
		this.db
			.query("UPDATE jobs SET progress_pct = ? WHERE id = ?")
			.run(clamped, jobId);
	}

	appendJobLog(entry: {
		jobId: string;
		seq: number;
		stream: JobLogEntry["stream"];
		line: string;
		ts: number;
	}): JobLogEntry {
		const cleanLine = redactSensitiveText(entry.line);
		const info = this.db
			.query(
				"INSERT INTO job_logs (job_id, seq, stream, line, ts) VALUES (?, ?, ?, ?, ?)",
			)
			.run(entry.jobId, entry.seq, entry.stream, cleanLine, entry.ts);
		return {
			id: Number(info.lastInsertRowid),
			jobId: entry.jobId,
			seq: entry.seq,
			stream: entry.stream,
			line: cleanLine,
			ts: entry.ts,
		};
	}

	interruptStaleJobs(now: number = Date.now()): number {
		const res = this.db
			.query(
				`UPDATE jobs
				 SET status = 'interrupted',
				     error_code = COALESCE(error_code, 'Interrupted'),
				     error_message = COALESCE(error_message, 'Process exited before job completed'),
				     finished_at = COALESCE(finished_at, ?)
				 WHERE status IN ('queued', 'running', 'waiting-for-lock', 'cancelling')`,
			)
			.run(now);
		return Number(res.changes ?? 0);
	}

	getJob(jobId: string): JobRecord | null {
		const row = this.db
			.query(
				"SELECT id, domain, kind, lane, lock_scope, status, cancel_mode, dedupe_key, progress_pct, phase, argv_preview_json, error_code, error_message, created_at, started_at, finished_at FROM jobs WHERE id = ?",
			)
			.get(jobId) as JobRow | null;

		return row ? mapJobRow(row) : null;
	}

	getJobLogs(jobId: string, afterSeq = 0): JobLogEntry[] {
		const rows = this.db
			.query(
				"SELECT id, job_id, seq, stream, line, ts FROM job_logs WHERE job_id = ? AND seq > ? ORDER BY seq ASC LIMIT 2001",
			)
			.all(jobId, afterSeq) as Array<{
			id: number;
			job_id: string;
			seq: number;
			stream: JobLogEntry["stream"];
			line: string;
			ts: number;
		}>;

		return rows.map((r) => ({
			id: r.id,
			jobId: r.job_id,
			seq: r.seq,
			stream: r.stream,
			line: r.line,
			ts: r.ts,
		}));
	}

	listTrashItems(includeResolved = false): TrashItemDto[] {
		const whereClause = includeResolved
			? ""
			: " WHERE status IN ('staging', 'staged')";
		const query = `SELECT id, job_id, original_path, staged_path, size_bytes, is_dir, item_count, status, created_at, expires_at, resolved_at FROM trash_items${whereClause} ${ORDER_BY_CREATED_DESC}`;

		const rows = this.db.query(query).all() as Array<{
			id: string;
			job_id: string;
			original_path: string;
			staged_path: string;
			size_bytes: number;
			is_dir: number;
			item_count: number;
			status: TrashItemDto["status"];
			created_at: number;
			expires_at: number;
			resolved_at: number | null;
		}>;

		return rows.map((r) => ({
			id: r.id,
			jobId: r.job_id,
			originalPath: r.original_path,
			stagedPath: r.staged_path,
			sizeBytes: r.size_bytes,
			isDir: r.is_dir === 1,
			itemCount: r.item_count,
			status: r.status,
			createdAt: r.created_at,
			expiresAt: r.expires_at,
			resolvedAt: r.resolved_at,
		}));
	}

	recordActionHistory(entry: {
		id: string;
		jobId: string | null;
		domain: DomainId;
		actionType: string;
		summary: string;
		bytesDelta: number;
		rollbackRef: string | null;
		inspector: InspectorMetadata;
		status: ActionHistoryDto["status"];
		createdAt?: number;
	}): void {
		const createdAt = entry.createdAt ?? Date.now();
		const cleanSummary = redactSensitiveText(entry.summary);
		const cleanInspector = redactInspectorMetadata(entry.inspector);
		this.db
			.query(
				`INSERT INTO action_history (id, job_id, domain, action_type, summary, bytes_delta, rollback_ref, inspector_json, status, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				entry.id,
				entry.jobId,
				entry.domain,
				entry.actionType,
				cleanSummary,
				entry.bytesDelta,
				entry.rollbackRef,
				JSON.stringify(cleanInspector),
				entry.status,
				createdAt,
			);
	}

	getActionHistory(limit = 100): ActionHistoryDto[] {
		const rows = this.db
			.query(
				`SELECT id, job_id, domain, action_type, summary, bytes_delta, rollback_ref, inspector_json, status, created_at FROM action_history ${ORDER_BY_CREATED_DESC} LIMIT ?`,
			)
			.all(limit) as Array<{
			id: string;
			job_id: string | null;
			domain: DomainId;
			action_type: string;
			summary: string;
			bytes_delta: number;
			rollback_ref: string | null;
			inspector_json: string;
			status: ActionHistoryDto["status"];
			created_at: number;
		}>;

		return rows.map((r) => ({
			id: r.id,
			jobId: r.job_id,
			domain: r.domain,
			actionType: r.action_type,
			summary: r.summary,
			bytesDelta: r.bytes_delta,
			rollbackRef: r.rollback_ref,
			inspector: safeJsonParseInspector(r.inspector_json, r.created_at),
			status: r.status,
			createdAt: r.created_at,
		}));
	}

	getCachedOverview(): OverviewSummary | null {
		return this.getLatestScanSnapshot<OverviewSummary>("smart-scan", "system");
	}

	getLatestOneTapReport(): OneTapOptimizeReport | null {
		return this.getLatestScanSnapshot<OneTapOptimizeReport>(
			"one-tap-report",
			"system",
		);
	}

	saveScanSnapshot(
		kind:
			| "smart-scan"
			| "storage-root"
			| "updates-summary"
			| "firmware-report"
			| "one-tap-report"
			| "cleaner-preview",
		rootPath: string,
		payload: unknown,
		totalBytes = 0,
		reclaimableBytes = 0,
		durationMs = 0,
		createdAt: number = Date.now(),
	): void {
		const id = `snap_${createdAt}_${Math.random().toString(36).slice(2, 8)}`;
		this.db
			.query(
				`INSERT INTO scan_snapshots (id, kind, root_path, payload_json, total_bytes, reclaimable_bytes, duration_ms, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				id,
				kind,
				rootPath,
				JSON.stringify(payload),
				totalBytes,
				reclaimableBytes,
				durationMs,
				createdAt,
			);
	}

	countScanSnapshots(kind?: string, rootPath?: string): number {
		const conditions: string[] = [];
		const params: string[] = [];
		if (kind !== undefined) {
			conditions.push("kind = ?");
			params.push(kind);
		}
		if (rootPath !== undefined) {
			conditions.push("root_path = ?");
			params.push(rootPath);
		}
		const where =
			conditions.length > 0 ? ` WHERE ${conditions.join(" AND ")}` : "";
		const row = this.db
			.query(`SELECT COUNT(*) AS c FROM scan_snapshots${where}`)
			.get(...params) as { c: number };
		return row.c;
	}

	getLatestScanSnapshot<T>(kind: string, rootPath: string): T | null {
		const row = this.db
			.query(
				`SELECT payload_json FROM scan_snapshots WHERE kind = ? AND root_path = ? ${ORDER_BY_CREATED_DESC} LIMIT 1`,
			)
			.get(kind, rootPath) as { payload_json: string } | null;
		if (!row) return null;
		try {
			return JSON.parse(row.payload_json) as T;
		} catch {
			return null;
		}
	}

	deleteScanSnapshots(kind: string, rootPath: string): void {
		this.db
			.query("DELETE FROM scan_snapshots WHERE kind = ? AND root_path = ?")
			.run(kind, rootPath);
	}

	recordTelemetrySample(snapshot: TelemetrySnapshot): void {
		this.db
			.query(
				`INSERT OR REPLACE INTO telemetry_samples (
					ts, resolution, cpu_pct, load_1m, mem_used_bytes, mem_avail_bytes, swap_used_bytes, swap_total_bytes,
					psi_cpu_some, psi_mem_some, psi_io_some, disk_read_bps, disk_write_bps,
					net_rx_bps, net_tx_bps, temp_max_mc, temp_limit_mc, fan_max_rpm
				) VALUES (?, 'raw', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				snapshot.ts,
				snapshot.cpuPct,
				snapshot.loadAvg[0] ?? 0,
				snapshot.memUsedBytes,
				snapshot.memAvailBytes,
				snapshot.swapUsedBytes,
				snapshot.swapTotalBytes,
				snapshot.psiCpuSome ?? -1,
				snapshot.psiMemSome ?? -1,
				snapshot.psiIoSome ?? -1,
				snapshot.diskReadBps,
				snapshot.diskWriteBps,
				snapshot.netRxBps,
				snapshot.netTxBps,
				snapshot.tempMaxMc,
				snapshot.tempLimitMc ?? null,
				snapshot.fanMaxRpm ?? null,
			);
	}

	queryTelemetrySamples(
		resolution: "raw" | "5m",
		sinceTs: number,
		limit = 500,
		now: number = Date.now(),
	): TelemetrySnapshot[] {
		if (limit <= 0) return [];

		interface TelemetrySampleRow {
			ts: number;
			cpu_pct: number;
			load_1m: number;
			mem_used_bytes: number;
			mem_avail_bytes: number;
			swap_used_bytes: number;
			swap_total_bytes: number;
			psi_cpu_some: number;
			psi_mem_some: number;
			psi_io_some: number;
			disk_read_bps: number;
			disk_write_bps: number;
			net_rx_bps: number;
			net_tx_bps: number;
			temp_max_mc: number;
			temp_limit_mc: number | null;
			fan_max_rpm: number | null;
		}

		const RAW_COLS = `cpu_pct, load_1m, mem_used_bytes, mem_avail_bytes, swap_used_bytes, swap_total_bytes,
			psi_cpu_some, psi_mem_some, psi_io_some, disk_read_bps, disk_write_bps,
			net_rx_bps, net_tx_bps, temp_max_mc, temp_limit_mc, fan_max_rpm`;
		const AGG_COLS = `AVG(cpu_pct) AS cpu_pct,
			AVG(load_1m) AS load_1m,
			CAST(AVG(mem_used_bytes) AS INTEGER) AS mem_used_bytes,
			CAST(AVG(mem_avail_bytes) AS INTEGER) AS mem_avail_bytes,
			CAST(AVG(swap_used_bytes) AS INTEGER) AS swap_used_bytes,
			CAST(MAX(swap_total_bytes) AS INTEGER) AS swap_total_bytes,
			AVG(psi_cpu_some) AS psi_cpu_some,
			AVG(psi_mem_some) AS psi_mem_some,
			AVG(psi_io_some) AS psi_io_some,
			CAST(AVG(disk_read_bps) AS INTEGER) AS disk_read_bps,
			CAST(AVG(disk_write_bps) AS INTEGER) AS disk_write_bps,
			CAST(AVG(net_rx_bps) AS INTEGER) AS net_rx_bps,
			CAST(AVG(net_tx_bps) AS INTEGER) AS net_tx_bps,
			MAX(temp_max_mc) AS temp_max_mc,
			MAX(temp_limit_mc) AS temp_limit_mc,
			MAX(fan_max_rpm) AS fan_max_rpm`;

		const FIVE_MIN_MS = 300_000;
		const spanMs = Math.max(1, now - sinceTs);
		let rows: TelemetrySampleRow[];

		if (resolution === "raw") {
			// When spanning > 2h of raw ticks, downsample evenly into <= limit buckets
			// keeping the newest buckets up to `now` instead of truncating the tail.
			if (spanMs > 2 * 60 * 60 * 1000) {
				const bucketMs = Math.max(2000, Math.floor(spanMs / limit) + 1);
				rows = (
					this.db
						.query(
							`WITH bucketed AS (
								SELECT
									CAST((ts - ?) / ? AS INTEGER) AS bucket_idx,
									ts AS sample_ts,
									${RAW_COLS}
								FROM telemetry_samples
								WHERE resolution = 'raw' AND ts >= ?
							),
							grouped AS (
								SELECT
									MAX(sample_ts) AS bucket_ts,
									${AGG_COLS}
								FROM bucketed
								GROUP BY bucket_idx
							)
							SELECT bucket_ts AS ts, ${RAW_COLS}
							FROM grouped
							ORDER BY bucket_ts DESC
							LIMIT ?`,
						)
						.all(sinceTs, bucketMs, sinceTs, limit) as TelemetrySampleRow[]
				).reverse();
			} else {
				rows = (
					this.db
						.query(
							`SELECT ts, ${RAW_COLS}
							 FROM telemetry_samples
							 WHERE resolution = 'raw' AND ts >= ?
							 ORDER BY ts DESC
							 LIMIT ?`,
						)
						.all(sinceTs, limit) as TelemetrySampleRow[]
				).reverse();
			}
		} else {
			// Pre-aggregate recent 'raw' samples into 5m buckets before unioning with stored '5m'
			// rollups so boundary/mixed buckets keep 1:1 weight parity per 5m interval.
			const fiveMinPointsCte = `WITH five_min_points AS (
				SELECT
					bucket_ts,
					${AGG_COLS}
				FROM (
					SELECT
						ts AS bucket_ts,
						${RAW_COLS}
					FROM telemetry_samples
					WHERE resolution = '5m' AND ts >= ?
					UNION ALL
					SELECT
						(ts / ${FIVE_MIN_MS}) * ${FIVE_MIN_MS} AS bucket_ts,
						${AGG_COLS}
					FROM telemetry_samples
					WHERE resolution = 'raw' AND ts >= ?
					GROUP BY (ts / ${FIVE_MIN_MS}) * ${FIVE_MIN_MS}
				)
				GROUP BY bucket_ts
			)`;

			if (spanMs > limit * FIVE_MIN_MS) {
				const bucketMs =
					Math.ceil((Math.floor(spanMs / limit) + 1) / FIVE_MIN_MS) *
					FIVE_MIN_MS;
				rows = (
					this.db
						.query(
							`${fiveMinPointsCte},
							bucketed AS (
								SELECT
									CAST((CASE WHEN bucket_ts > ? THEN bucket_ts - ? ELSE 0 END) / ? AS INTEGER) AS bucket_idx,
									bucket_ts,
									${RAW_COLS}
								FROM five_min_points
							),
							grouped AS (
								SELECT
									MAX(?, MAX(bucket_ts)) AS clamped_ts,
									${AGG_COLS}
								FROM bucketed
								GROUP BY bucket_idx
							)
							SELECT clamped_ts AS ts, ${RAW_COLS}
							FROM grouped
							ORDER BY clamped_ts DESC
							LIMIT ?`,
						)
						.all(
							sinceTs,
							sinceTs,
							sinceTs,
							sinceTs,
							bucketMs,
							sinceTs,
							limit,
						) as TelemetrySampleRow[]
				).reverse();
			} else {
				rows = (
					this.db
						.query(
							`${fiveMinPointsCte}
							SELECT
								MAX(?, bucket_ts) AS ts,
								${RAW_COLS}
							FROM five_min_points
							ORDER BY bucket_ts DESC
							LIMIT ?`,
						)
						.all(sinceTs, sinceTs, sinceTs, limit) as TelemetrySampleRow[]
				).reverse();
			}
		}

		return rows.map((r) => ({
			ts: r.ts,
			cpuPct: r.cpu_pct,
			perCorePct: [],
			loadAvg: [r.load_1m, r.load_1m, r.load_1m],
			memUsedBytes: r.mem_used_bytes,
			memAvailBytes: r.mem_avail_bytes,
			memTotalBytes: r.mem_used_bytes + r.mem_avail_bytes,
			swapUsedBytes: r.swap_used_bytes,
			swapTotalBytes:
				r.swap_total_bytes > 0 ? r.swap_total_bytes : r.swap_used_bytes,
			psiCpuSome: r.psi_cpu_some < 0 ? null : r.psi_cpu_some,
			psiMemSome: r.psi_mem_some < 0 ? null : r.psi_mem_some,
			psiIoSome: r.psi_io_some < 0 ? null : r.psi_io_some,
			diskReadBps: r.disk_read_bps,
			diskWriteBps: r.disk_write_bps,
			netRxBps: r.net_rx_bps,
			netTxBps: r.net_tx_bps,
			tempMaxMc: r.temp_max_mc,
			tempLimitMc: r.temp_limit_mc,
			fanMaxRpm: r.fan_max_rpm,
			topProcesses: [],
			failedUnits: [],
			journalUsageBytes: 0,
			inspector: { accountingBasis: "procfs", timestamp: r.ts },
		}));
	}

	insertTrashItem(item: {
		id: string;
		jobId: string;
		originalPath: string;
		stagedPath: string;
		sizeBytes: number;
		isDir: boolean;
		itemCount?: number;
		dev?: number;
		ino?: number;
		mode?: number;
		status?: TrashItemStatus;
		createdAt: number;
		expiresAt: number;
	}): void {
		this.db
			.query(
				`INSERT INTO trash_items (
					id, job_id, original_path, staged_path, size_bytes, is_dir, item_count,
					dev, ino, mode, status, created_at, expires_at
				) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				item.id,
				item.jobId,
				item.originalPath,
				item.stagedPath,
				item.sizeBytes,
				item.isDir ? 1 : 0,
				item.itemCount ?? 1,
				item.dev ?? 0,
				item.ino ?? 0,
				item.mode ?? 0,
				item.status ?? "staging",
				item.createdAt,
				item.expiresAt,
			);
	}

	listIncompleteTrashItems(): Array<{
		id: string;
		originalPath: string;
		stagedPath: string;
		status: "staging" | "copied";
	}> {
		const rows = this.db
			.query(
				"SELECT id, original_path, staged_path, status FROM trash_items WHERE status IN ('staging', 'copied')",
			)
			.all() as Array<{
			id: string;
			original_path: string;
			staged_path: string;
			status: "staging" | "copied";
		}>;
		return rows.map((r) => ({
			id: r.id,
			originalPath: r.original_path,
			stagedPath: r.staged_path,
			status: r.status,
		}));
	}

	applyTrashReconciliation(
		updates: Array<{
			id: string;
			status: TrashItemStatus;
			resolvedAt: number | null;
		}>,
	): void {
		if (updates.length === 0) return;
		const stmt = this.db.query(
			"UPDATE trash_items SET status = ?, resolved_at = ? WHERE id = ?",
		);
		const tx = this.db.transaction(() => {
			for (const update of updates) {
				stmt.run(update.status, update.resolvedAt, update.id);
			}
		});
		tx();
	}

	updateTrashItemStatus(
		id: string,
		status: TrashItemStatus,
		resolvedAt: number | null = Date.now(),
	): void {
		this.db
			.query("UPDATE trash_items SET status = ?, resolved_at = ? WHERE id = ?")
			.run(status, resolvedAt, id);
	}

	pruneRetention(now: number = Date.now()): void {
		const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
		const ninetyDaysAgo = now - 90 * 24 * 60 * 60 * 1000;
		const oneEightyDaysAgo = now - 180 * 24 * 60 * 60 * 1000;
		const oneDayAgo = now - 24 * 60 * 60 * 1000;

		const tx = this.db.transaction(() => {
			this.db.query("DELETE FROM job_logs WHERE ts < ?").run(thirtyDaysAgo);
			// Roll up >24h raw telemetry samples into 5-minute buckets before pruning raw rows.
			this.db
				.query(
					`INSERT OR REPLACE INTO telemetry_samples (
						ts, resolution, cpu_pct, load_1m, mem_used_bytes, mem_avail_bytes, swap_used_bytes, swap_total_bytes,
						psi_cpu_some, psi_mem_some, psi_io_some, disk_read_bps, disk_write_bps,
						net_rx_bps, net_tx_bps, temp_max_mc, temp_limit_mc, fan_max_rpm
					)
					SELECT
						(ts / 300000) * 300000 AS bucket_ts,
						'5m',
						AVG(cpu_pct),
						AVG(load_1m),
						CAST(AVG(mem_used_bytes) AS INTEGER),
						CAST(AVG(mem_avail_bytes) AS INTEGER),
						CAST(AVG(swap_used_bytes) AS INTEGER),
						CAST(MAX(swap_total_bytes) AS INTEGER),
						AVG(psi_cpu_some),
						AVG(psi_mem_some),
						AVG(psi_io_some),
						CAST(AVG(disk_read_bps) AS INTEGER),
						CAST(AVG(disk_write_bps) AS INTEGER),
						CAST(AVG(net_rx_bps) AS INTEGER),
						CAST(AVG(net_tx_bps) AS INTEGER),
						MAX(temp_max_mc),
						MAX(temp_limit_mc),
						MAX(fan_max_rpm)
					FROM telemetry_samples
					WHERE resolution = 'raw' AND ts < ?
					GROUP BY bucket_ts`,
				)
				.run(oneDayAgo);
			this.db
				.query(
					"DELETE FROM telemetry_samples WHERE resolution = 'raw' AND ts < ?",
				)
				.run(oneDayAgo);
			this.db
				.query(
					"DELETE FROM telemetry_samples WHERE resolution = '5m' AND ts < ?",
				)
				.run(thirtyDaysAgo);
			this.db
				.query("DELETE FROM action_history WHERE created_at < ?")
				.run(oneEightyDaysAgo);
			this.db
				.query(
					"DELETE FROM trash_items WHERE status IN ('restored', 'purged', 'missing', 'failed', 'cancelled') AND resolved_at < ?",
				)
				.run(ninetyDaysAgo);

			// Keep latest 5 bounded snapshots per (kind, root_path).
			this.db.exec(`
				DELETE FROM scan_snapshots
				WHERE id NOT IN (
					SELECT id FROM (
						SELECT id, ROW_NUMBER() OVER (PARTITION BY kind, root_path ${ORDER_BY_CREATED_DESC}) AS rn
						FROM scan_snapshots
					) WHERE rn <= 5
				);
			`);

			// Keep last 500 terminal jobs or 90d, preserving any referenced by active trash_items.
			// action_history.job_id uses ON DELETE SET NULL with self-contained inspector_json.
			this.db
				.query(
					`DELETE FROM jobs
					 WHERE status IN ('succeeded', 'failed', 'cancelled', 'interrupted')
					   AND created_at < ?
					   AND id NOT IN (SELECT job_id FROM trash_items)
					   AND id NOT IN (SELECT id FROM jobs ${ORDER_BY_CREATED_DESC} LIMIT 500)`,
				)
				.run(ninetyDaysAgo);
		});
		tx();
		this.db.exec("PRAGMA incremental_vacuum(200);");
		safeChmod(this.dbPath, 0o600);
		safeChmod(`${this.dbPath}-wal`, 0o600);
		safeChmod(`${this.dbPath}-shm`, 0o600);
	}

	getMaintenanceStats(): DatabaseMaintenanceStats {
		const countOf = (table: string): number =>
			(
				this.db.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as {
					c: number;
				}
			).c;
		let dbSizeBytes = 0;
		let walSizeBytes = 0;
		try {
			dbSizeBytes = statSync(this.dbPath).size;
		} catch {
			dbSizeBytes = 0;
		}
		try {
			walSizeBytes = existsSync(`${this.dbPath}-wal`)
				? statSync(`${this.dbPath}-wal`).size
				: 0;
		} catch {
			walSizeBytes = 0;
		}
		return {
			dbPath: this.dbPath,
			dbSizeBytes,
			walSizeBytes,
			jobCount: countOf("jobs"),
			logCount: countOf("job_logs"),
			telemetryCount: countOf("telemetry_samples"),
			historyCount: countOf("action_history"),
			trashCount: countOf("trash_items"),
		};
	}

	compactDatabase(now: number = Date.now()): DatabaseMaintenanceStats {
		this.pruneRetention(now);
		this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
		this.db.exec("PRAGMA incremental_vacuum(200);");
		safeChmod(this.dbPath, 0o600);
		safeChmod(`${this.dbPath}-wal`, 0o600);
		safeChmod(`${this.dbPath}-shm`, 0o600);
		return this.getMaintenanceStats();
	}

	close(): void {
		if (this.closed) return;
		this.closed = true;
		try {
			this.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
		} finally {
			this.db.close();
		}
	}
}

interface JobRow {
	id: string;
	domain: DomainId;
	kind: string;
	lane: JobRecord["lane"];
	lock_scope: JobLockScope;
	status: JobRecord["status"];
	cancel_mode: JobRecord["cancelMode"];
	dedupe_key: string | null;
	progress_pct: number;
	phase: string | null;
	argv_preview_json: string;
	error_code: string | null;
	error_message: string | null;
	created_at: number;
	started_at: number | null;
	finished_at: number | null;
}

function mapJobRow(r: JobRow): JobRecord {
	return {
		id: r.id,
		domain: r.domain,
		kind: r.kind,
		lane: r.lane,
		lockScope: r.lock_scope,
		status: r.status,
		cancelMode: r.cancel_mode,
		dedupeKey: r.dedupe_key ?? undefined,
		progressPct: r.progress_pct,
		phase:
			r.phase === "preparing" ||
			r.phase === "committing" ||
			r.phase === "verifying"
				? (r.phase as JobPhase)
				: undefined,
		argvPreview: safeJsonParseArray(r.argv_preview_json),
		errorCode: r.error_code ?? undefined,
		errorMessage: r.error_message ?? undefined,
		createdAt: r.created_at,
		startedAt: r.started_at ?? undefined,
		finishedAt: r.finished_at ?? undefined,
	};
}

function safeJsonParseArray(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed)
			? parsed.filter((x): x is string => typeof x === "string")
			: [];
	} catch {
		return [];
	}
}

function redactInspectorMetadata(meta: InspectorMetadata): InspectorMetadata {
	return {
		...meta,
		paths: meta.paths?.map((p) => redactSensitiveText(p)),
		argv: meta.argv?.map((a) => redactSensitiveText(a)),
		notes: meta.notes ? redactSensitiveText(meta.notes) : undefined,
	};
}

function safeJsonParseInspector(
	raw: string,
	fallbackTs: number,
): InspectorMetadata {
	try {
		return JSON.parse(raw) as InspectorMetadata;
	} catch {
		return { timestamp: fallbackTs };
	}
}
