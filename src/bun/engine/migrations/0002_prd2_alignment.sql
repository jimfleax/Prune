-- Prune v1.0 PRD 2 Alignment Migration (0002_prd2_alignment.sql)

-- 1. Add lock_scope to jobs and enforce active-only dedupe uniqueness.
ALTER TABLE jobs ADD COLUMN lock_scope TEXT NOT NULL DEFAULT 'none';

CREATE UNIQUE INDEX IF NOT EXISTS idx_jobs_active_dedupe
	ON jobs(dedupe_key)
	WHERE dedupe_key IS NOT NULL
	  AND status IN ('queued', 'running', 'waiting-for-lock', 'cancelling');

-- 2. Rebuild telemetry_samples with composite PRIMARY KEY (ts, resolution).
CREATE TABLE telemetry_samples_v2 (
	ts INTEGER NOT NULL,
	resolution TEXT NOT NULL,
	cpu_pct REAL NOT NULL,
	mem_used_bytes INTEGER NOT NULL,
	mem_avail_bytes INTEGER NOT NULL,
	swap_used_bytes INTEGER NOT NULL,
	psi_cpu_some REAL NOT NULL,
	psi_mem_some REAL NOT NULL,
	psi_io_some REAL NOT NULL,
	disk_read_bps INTEGER NOT NULL,
	disk_write_bps INTEGER NOT NULL,
	temp_max_mc INTEGER NOT NULL,
	PRIMARY KEY (ts, resolution)
);

INSERT OR IGNORE INTO telemetry_samples_v2 (
	ts, resolution, cpu_pct, mem_used_bytes, mem_avail_bytes, swap_used_bytes,
	psi_cpu_some, psi_mem_some, psi_io_some, disk_read_bps, disk_write_bps, temp_max_mc
)
SELECT
	ts, resolution, cpu_pct, mem_used_bytes, mem_avail_bytes, swap_used_bytes,
	psi_cpu_some, psi_mem_some, psi_io_some, disk_read_bps, disk_write_bps, temp_max_mc
FROM telemetry_samples;

DROP TABLE telemetry_samples;
ALTER TABLE telemetry_samples_v2 RENAME TO telemetry_samples;
CREATE INDEX IF NOT EXISTS idx_telemetry_res_ts ON telemetry_samples(resolution, ts DESC);

-- 3. Rebuild action_history with nullable job_id ON DELETE SET NULL so jobs can expire at 90d.
CREATE TABLE action_history_v2 (
	id TEXT PRIMARY KEY,
	job_id TEXT REFERENCES jobs(id) ON DELETE SET NULL,
	domain TEXT NOT NULL,
	action_type TEXT NOT NULL,
	summary TEXT NOT NULL,
	bytes_delta INTEGER NOT NULL DEFAULT 0,
	rollback_ref TEXT,
	inspector_json TEXT NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL
);

INSERT INTO action_history_v2 (
	id, job_id, domain, action_type, summary, bytes_delta, rollback_ref, inspector_json, status, created_at
)
SELECT
	id, job_id, domain, action_type, summary, bytes_delta, rollback_ref, inspector_json, status, created_at
FROM action_history;

DROP TABLE action_history;
ALTER TABLE action_history_v2 RENAME TO action_history;
CREATE INDEX IF NOT EXISTS idx_action_history_created ON action_history(created_at DESC);
