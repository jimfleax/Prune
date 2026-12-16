import type { InspectorMetadata, PackageManagerId } from "./system";

export type UpdateTag = "security" | "kernel" | "reboot-likely";

export interface UpdatePackageItem {
	name: string;
	arch?: string;
	branch?: string;
	currentVersion: string;
	newVersion: string;
	source: PackageManagerId;
	downloadBytes?: number;
	tags: UpdateTag[];
}

export interface UpdateSummary {
	items: UpdatePackageItem[];
	previewDigestBySource?: Partial<Record<PackageManagerId, string>>;
	orphanCount: number;
	lastCheckedAt: number;
	isOfflineFallback: boolean;
	rebootRequired: boolean;
	snapshotConfigured: boolean;
	batteryLow?: boolean;
	inspector: InspectorMetadata;
}

export interface UpdateApplyResult {
	source: PackageManagerId;
	upgradedCount: number;
	preSnapshotId?: string;
	postSnapshotId?: string;
	rebootRequired: boolean;
	recoveryHint?: string;
}
