/**
 * @file cleaner.ts
 * @description Shared DTOs and target identifiers for system cleanup previews and execution reports.
 * @architecture Shared schema in `src/shared/schemas/` consumed by `src/bun/domains/cleaner/` and `src/mainview/features/cleaner/`.
 * @agent_note Adding a `CleanupTargetId` requires corresponding adapter support in the cleaner domain and UI labels.
 */

import type { InspectorMetadata } from "./system";

/** Risk classification governing default selection and confirmation friction for cleanup targets. */
export type CleanupRiskTier = "safe" | "review" | "high-friction";

/** Supported cleanup target identifiers across unprivileged and privileged cleaners. */
export type CleanupTargetId =
	| "thumbnails"
	| "browser_caches"
	| "flatpak_unused"
	| "pkg_cache_old"
	| "journal_vacuum"
	| "pkg_orphans"
	| "dev_caches"
	| "coredumps"
	| "downloads_old"
	| "xdg_trash"
	| "prune_staging_trash";

/** Single cleanup category previewed with estimated reclaimable bytes and safety metadata. */
export interface CleanupPreviewItem {
	id: CleanupTargetId;
	title: string;
	description: string;
	tier: CleanupRiskTier;
	defaultChecked: boolean;
	estimatedBytes: number;
	itemCount: number;
	requiresPrivilege: boolean;
	warningBadge?: string;
	expectedPackages?: string[];
	expectedRuntimes?: string[];
	expectedCount?: number;
	previewDigest?: string;
	hardlinkExcludedBytes?: number;
	candidatePaths?: string[];
	candidateTrashIds?: string[];
	inspector: InspectorMetadata;
}

/** Aggregated cleanup preview containing all scanned targets and a drift-detection hash. */
export interface CleanupPreviewResult {
	items: CleanupPreviewItem[];
	previewHash: string;
}

/** Summary report produced after applying one or more cleanup targets. */
export interface CleanupReport {
	freedBytes: number;
	stagedCount: number;
	appliedTargetIds: CleanupTargetId[];
	rollbackRef?: string;
	completedAt: number;
}
