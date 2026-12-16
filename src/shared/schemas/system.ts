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

export type PrivilegeLeaseState = "locked" | "unlocked" | "unavailable";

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

export interface SettingsDto {
	theme: "dark" | "light";
	density: "comfortable" | "compact";
	reducedMotion: "auto" | "on" | "off";
	privilegeLeaseTimeout: "after-task" | "5m" | "10m" | "15m";
	snapshotsDefaultOn: boolean;
	trashAutoPurge: "off" | "14d" | "30d" | "90d";
	keepInTray: boolean;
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
