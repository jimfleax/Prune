/**
 * @file system.ts
 * @description Shared system-wide DTOs for distro capabilities, mount classification, jobs, logs, trash, and settings.
 * @architecture Core schema in `src/shared/schemas/` referenced by almost every backend engine/domain and frontend feature.
 * @agent_note Changes to `JobRecord`, `SystemCapabilities`, or `SettingsDto` must stay backward-compatible with SQLite migrations and RPC callers.
 */

/** Normalized Linux distribution family identifier. */
export type DistroFamily = "fedora" | "debian" | "arch" | "suse" | "unknown";

export type PackageManagerId =
	"dnf" | "apt" | "pacman" | "flatpak" | "zypper" | "snap";

export type SnapshotToolId = "snapper" | "timeshift";

export type FilesystemType =
	"ext4" | "btrfs" | "xfs" | "zfs" | "fuseblk" | "other";

export type MountClassification =
	"tier1" | "best-effort" | "manual-fuse" | "excluded";

export interface MountInfoEntry {
	mountPoint: string;
	source: string;
	fsType: string;
	normalizedFs: FilesystemType;
	classification: MountClassification;
	excludeReason?: string;
	isReadOnly: boolean;
	subvolume?: string;
}

/** Detected host OS capabilities, package managers, privilege helper state, and mount inventory. */
export interface SystemCapabilities {
	distroId: string;
	distroName: string;
	distroFamily: DistroFamily;
	packageManagers: PackageManagerId[];
	snapshotTools: SnapshotToolId[];
	snapperConfig?: string | null;
	networkOnline?: boolean;
	isImmutableOs: boolean;
	immutableReason?: string;
	hasSystemd: boolean;
	hasPolkitAgent: boolean;
	hasHelperInstalled: boolean;
	helperUpToDate?: boolean;
	outdatedHelperFiles?: string[];
	helperPath?: string;
	hasFwupd: boolean;
	hasPkexec: boolean;
	hasJournalctl: boolean;
	hasSensors: boolean;
	mounts: MountInfoEntry[];
	excludedMounts: MountInfoEntry[];
}

export type AccountingBasis =
	"allocated" | "apparent" | "repo-reported" | "procfs";

/** Provenance metadata attached to domain reports for the UI Inspector drawer. */
export interface InspectorMetadata {
	paths?: string[];
	argv?: string[];
	accountingBasis?: AccountingBasis;
	timestamp: number;
	jobId?: string;
	notes?: string;
}

export type DomainId =
	| "overview"
	| "storage"
	| "cleaner"
	| "telemetry"
	| "updates"
	| "firmware-drivers";

export type JobLane = "telemetry" | "scan" | "probe" | "mutation";

export type JobLockScope = "pkg-db" | "fwupd" | "none";

export type JobStatus =
	| "queued"
	| "running"
	| "waiting-for-lock"
	| "cancelling"
	| "succeeded"
	| "failed"
	| "cancelled"
	| "interrupted";

export type CancelMode = "immediate" | "commit-guarded";

export type JobPhase = "preparing" | "committing" | "verifying";

/** Persistent background job record tracked in SQLite and streamed to the UI. */
export interface JobRecord {
	id: string;
	domain: DomainId;
	kind: string;
	lane: JobLane;
	lockScope?: JobLockScope;
	status: JobStatus;
	cancelMode: CancelMode;
	dedupeKey?: string;
	progressPct: number;
	phase?: JobPhase;
	argvPreview: string[];
	errorCode?: string;
	errorMessage?: string;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
}

export interface JobLogEntry {
	id: number;
	jobId: string;
	seq: number;
	stream: "stdout" | "stderr" | "meta";
	line: string;
	ts: number;
}

export interface JobLogBatchEvent {
	jobId: string;
	entries: JobLogEntry[];
	droppedHeadCount?: number;
}

export interface JobSubmitResult {
	jobId: string;
	deduplicated: boolean;
}

type PrivilegeLeaseState = "locked" | "unlocked" | "unavailable";

export interface PrivilegeStatusDto {
	state: PrivilegeLeaseState;
	scope: "session" | "firmware" | null;
	expiresAt: number | null;
	remainingMs: number | null;
	helperInstalled: boolean;
	helperPath: string | null;
	polkitAgentDetected: boolean;
	commitGuardedActive?: boolean;
	inUse?: boolean;
}

export type TrashItemStatus =
	| "staging"
	| "copied"
	| "staged"
	| "restored"
	| "purged"
	| "missing"
	| "failed"
	| "cancelled";

export interface TrashItemDto {
	id: string;
	jobId: string;
	originalPath: string;
	stagedPath: string;
	sizeBytes: number;
	isDir: boolean;
	itemCount: number;
	status: TrashItemStatus;
	createdAt: number;
	expiresAt: number;
	resolvedAt: number | null;
}

export interface ActionHistoryDto {
	id: string;
	jobId: string | null;
	domain: DomainId;
	actionType: string;
	summary: string;
	bytesDelta: number;
	rollbackRef: string | null;
	inspector: InspectorMetadata;
	status: "succeeded" | "failed" | "cancelled";
	createdAt: number;
}

export const SETTINGS_THEMES = ["dark", "light"] as const;
export const SETTINGS_DENSITIES = ["comfortable", "compact"] as const;
export const SETTINGS_REDUCED_MOTIONS = ["auto", "on", "off"] as const;
export const PRIVILEGE_LEASE_TIMEOUTS = [
	"after-task",
	"5m",
	"10m",
	"15m",
] as const;
export const TRASH_AUTO_PURGE_OPTIONS = ["off", "14d", "30d", "90d"] as const;

export interface SettingsDto {
	theme: (typeof SETTINGS_THEMES)[number];
	density: (typeof SETTINGS_DENSITIES)[number];
	reducedMotion: (typeof SETTINGS_REDUCED_MOTIONS)[number];
	privilegeLeaseTimeout: (typeof PRIVILEGE_LEASE_TIMEOUTS)[number];
	snapshotsDefaultOn: boolean;
	trashAutoPurge: (typeof TRASH_AUTO_PURGE_OPTIONS)[number];
	keepInTray: boolean;
}

const SETTINGS_VALIDATORS: {
	[K in keyof SettingsDto]: (value: unknown) => value is SettingsDto[K];
} = {
	theme: (v): v is SettingsDto["theme"] =>
		(SETTINGS_THEMES as readonly unknown[]).includes(v),
	density: (v): v is SettingsDto["density"] =>
		(SETTINGS_DENSITIES as readonly unknown[]).includes(v),
	reducedMotion: (v): v is SettingsDto["reducedMotion"] =>
		(SETTINGS_REDUCED_MOTIONS as readonly unknown[]).includes(v),
	privilegeLeaseTimeout: (v): v is SettingsDto["privilegeLeaseTimeout"] =>
		(PRIVILEGE_LEASE_TIMEOUTS as readonly unknown[]).includes(v),
	snapshotsDefaultOn: (v): v is boolean => typeof v === "boolean",
	trashAutoPurge: (v): v is SettingsDto["trashAutoPurge"] =>
		(TRASH_AUTO_PURGE_OPTIONS as readonly unknown[]).includes(v),
	keepInTray: (v): v is boolean => typeof v === "boolean",
};

/** Validates whether `value` is legal for settings key `key`. */
export function isValidSettingValue<K extends keyof SettingsDto>(
	key: K,
	value: unknown,
): value is SettingsDto[K];
export function isValidSettingValue(key: string, value: unknown): boolean;
export function isValidSettingValue(key: string, value: unknown): boolean {
	if (!Object.hasOwn(SETTINGS_VALIDATORS, key)) {
		return false;
	}
	return SETTINGS_VALIDATORS[key as keyof SettingsDto](value);
}

export type SettingsPatchValidationResult =
	{ ok: true; patch: Partial<SettingsDto> } | { ok: false; message: string };

/** Validates an untrusted settings patch object, skipping `undefined` fields. */
export function validateSettingsPatch(
	patch: unknown,
): SettingsPatchValidationResult {
	if (typeof patch !== "object" || patch === null || Array.isArray(patch)) {
		return {
			ok: false,
			message: "Settings patch must be a plain object",
		};
	}
	const clean: Partial<SettingsDto> = {};
	for (const [key, value] of Object.entries(patch)) {
		if (!Object.hasOwn(SETTINGS_VALIDATORS, key)) {
			return {
				ok: false,
				message: `Unknown setting key: ${key}`,
			};
		}
		if (value === undefined) {
			continue;
		}
		if (!isValidSettingValue(key, value)) {
			return {
				ok: false,
				message: `Invalid value for setting '${key}'`,
			};
		}
		(clean as Record<string, unknown>)[key] = value;
	}
	return { ok: true, patch: clean };
}

export interface DatabaseMaintenanceStats {
	dbPath: string;
	dbSizeBytes: number;
	walSizeBytes: number;
	jobCount: number;
	logCount: number;
	telemetryCount: number;
	historyCount: number;
	trashCount: number;
}

export interface DiagnosticsExportResult {
	exportPath: string;
	bytesWritten: number;
	exportedAt: number;
}

export interface HelperAssetDigest {
	targetPath: string;
	mode: number;
	sha256: string;
}

export interface HelperInstallResult {
	installed: boolean;
	updatedFiles: string[];
	capabilities: SystemCapabilities;
	privilegeStatus: PrivilegeStatusDto;
}
