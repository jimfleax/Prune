-- Prune v1.0 Initial Schema (0001_initial.sql)

CREATE TABLE IF NOT EXISTS schema_migrations (
	version TEXT PRIMARY KEY,
	applied_at INTEGER NOT NULL,
	checksum TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS jobs (
	id TEXT PRIMARY KEY,
	domain TEXT NOT NULL,
	kind TEXT NOT NULL,
	lane TEXT NOT NULL,
	status TEXT NOT NULL,
	cancel_mode TEXT NOT NULL,
	dedupe_key TEXT,
	progress_pct INTEGER NOT NULL DEFAULT 0,
	phase TEXT,
	argv_preview_json TEXT NOT NULL DEFAULT '[]',
	error_code TEXT,
	error_message TEXT,
	created_at INTEGER NOT NULL,
	started_at INTEGER,
	finished_at INTEGER,
	owner_pid INTEGER
);

CREATE INDEX IF NOT EXISTS idx_jobs_status ON jobs(status);
CREATE INDEX IF NOT EXISTS idx_jobs_created ON jobs(created_at DESC);

CREATE TABLE IF NOT EXISTS job_logs (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
	seq INTEGER NOT NULL,
	stream TEXT NOT NULL,
	line TEXT NOT NULL,
	ts INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_job_logs_job_seq ON job_logs(job_id, seq);

CREATE TABLE IF NOT EXISTS trash_items (
	id TEXT PRIMARY KEY,
	job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
	original_path TEXT NOT NULL,
	staged_path TEXT NOT NULL,
	size_bytes INTEGER NOT NULL,
	is_dir INTEGER NOT NULL,
	item_count INTEGER NOT NULL DEFAULT 1,
	dev INTEGER NOT NULL DEFAULT 0,
	ino INTEGER NOT NULL DEFAULT 0,
	mode INTEGER NOT NULL DEFAULT 0,
	sha256_head TEXT,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	expires_at INTEGER NOT NULL,
	resolved_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_trash_status ON trash_items(status);

CREATE TABLE IF NOT EXISTS scan_snapshots (
	id TEXT PRIMARY KEY,
	kind TEXT NOT NULL,
	root_path TEXT NOT NULL,
	payload_json TEXT NOT NULL,
	total_bytes INTEGER NOT NULL DEFAULT 0,
	reclaimable_bytes INTEGER NOT NULL DEFAULT 0,
	duration_ms INTEGER NOT NULL DEFAULT 0,
	created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_snapshots_lookup ON scan_snapshots(kind, root_path, created_at DESC);

CREATE TABLE IF NOT EXISTS telemetry_samples (
	ts INTEGER PRIMARY KEY,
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
	temp_max_mc INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_telemetry_res_ts ON telemetry_samples(resolution, ts DESC);

CREATE TABLE IF NOT EXISTS action_history (
	id TEXT PRIMARY KEY,
	job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE RESTRICT,
	domain TEXT NOT NULL,
	action_type TEXT NOT NULL,
	summary TEXT NOT NULL,
	bytes_delta INTEGER NOT NULL DEFAULT 0,
	rollback_ref TEXT,
	inspector_json TEXT NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_action_history_created ON action_history(created_at DESC);

CREATE TABLE IF NOT EXISTS settings (
	key TEXT PRIMARY KEY,
	value_json TEXT NOT NULL,
	updated_at INTEGER NOT NULL
);
