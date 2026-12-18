import type { InspectorMetadata } from "./system";

export type CleanupRiskTier = "safe" | "review" | "high-friction";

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

export interface CleanupPreviewResult {
	items: CleanupPreviewItem[];
	previewHash: string;
}

export interface CleanupReport {
	freedBytes: number;
	stagedCount: number;
	appliedTargetIds: CleanupTargetId[];
	rollbackRef?: string;
	completedAt: number;
}
