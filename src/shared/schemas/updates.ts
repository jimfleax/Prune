/**
 * @file updates.ts
 * @description Shared DTOs for pending package updates and update execution results.
 * @architecture Shared schema in `src/shared/schemas/` consumed by `src/bun/domains/updates/` and `src/mainview/features/updates/`.
 * @agent_note `previewDigestBySource` is used to detect package-list drift between check and apply.
 */

import type { InspectorMetadata, PackageManagerId } from "./system";

/** Classification tag highlighting security, kernel, or reboot-inducing updates. */
export type UpdateTag = "security" | "kernel" | "reboot-likely";

/** Single pending package update from a native package manager or Flatpak/Snap. */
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

/** Aggregated update check summary across all detected package sources. */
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

/** Result of applying updates for a single package source. */
export interface UpdateApplyResult {
	source: PackageManagerId;
	upgradedCount: number;
	preSnapshotId?: string;
	postSnapshotId?: string;
	rebootRequired: boolean;
	recoveryHint?: string;
}
