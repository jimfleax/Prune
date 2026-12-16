-- Add network, swap total, load, temp limit, and fan RPM telemetry history columns.
ALTER TABLE telemetry_samples ADD COLUMN net_rx_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telemetry_samples ADD COLUMN net_tx_bps INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telemetry_samples ADD COLUMN swap_total_bytes INTEGER NOT NULL DEFAULT 0;
ALTER TABLE telemetry_samples ADD COLUMN load_1m REAL NOT NULL DEFAULT 0;
ALTER TABLE telemetry_samples ADD COLUMN temp_limit_mc INTEGER;
ALTER TABLE telemetry_samples ADD COLUMN fan_max_rpm INTEGER;
