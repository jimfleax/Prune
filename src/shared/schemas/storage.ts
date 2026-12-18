/**
 * @file storage.ts
 * @description Shared DTOs for storage usage trees, large-file listings, Btrfs subvolumes, and live scan delta events.
 * @architecture Shared schema in `src/shared/schemas/` consumed by `src/bun/domains/storage/` and `src/mainview/features/storage/`.
 * @agent_note `StorageTreeDeltaEvent` is pushed over RPC during active scans to stream partial trees to the UI.
 */

import type { AccountingBasis, InspectorMetadata } from "./system";

/** Metadata for a single Btrfs subvolume or snapshot. */
export interface BtrfsSubvolumeEntry {
	id: number;
	path: string;
	isSnapshot: boolean;
	isReadOnly: boolean;
	exclusiveBytes?: number | null;
}

/** Recursive directory/file node in a scanned storage treemap. */
export interface StorageNode {
	name: string;
	path: string;
	sizeBytes: number;
	apparentBytes: number;
	itemCount: number;
	isDir: boolean;
	isSubvolume?: boolean;
	isSyntheticOther?: boolean;
	children?: StorageNode[];
}

export interface LargeFileEntry {
	path: string;
	sizeBytes: number;
	apparentBytes: number;
	modifiedAt: number;
	writable: boolean;
}

/** Completed storage scan report including tree, large files, and Btrfs status. */
export interface StorageInsights {
	rootPath: string;
	basis: AccountingBasis;
	totalBytes: number;
	apparentTotalBytes: number;
	eaccesCount: number;
	btrfsSnapshotsActive: boolean;
	tree: StorageNode;
	largeFiles: LargeFileEntry[];
	scannedAt: number;
	inspector: InspectorMetadata;
}

/** Incremental progress event emitted during a running storage scan. */
export interface StorageTreeDeltaEvent {
	jobId: string;
	rootPath: string;
	scannedFiles: number;
	scannedBytes: number;
	eaccesCount: number;
	partialTree: StorageNode;
	isFinal: boolean;
}
