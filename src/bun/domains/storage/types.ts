import type { LargeFileEntry, StorageNode } from "#shared/schemas/storage.ts";
import type {
	AccountingBasis,
	MountInfoEntry,
} from "#shared/schemas/system.ts";

export interface StorageScanOptions {
	rootPath: string;
	basis: AccountingBasis;
	allowManualFuse?: boolean;
	mounts: MountInfoEntry[];
	excludedMounts: MountInfoEntry[];
	maxDepth?: number;
	topN?: number;
	largeFileMinBytes?: number;
	signal?: AbortSignal;
	onDelta?: (delta: {
		scannedFiles: number;
		scannedBytes: number;
		eaccesCount: number;
		partialTree: StorageNode;
	}) => void;
}

export interface StorageScanOutput {
	rootPath: string;
	basis: AccountingBasis;
	totalBytes: number;
	apparentTotalBytes: number;
	eaccesCount: number;
	btrfsSnapshotsActive: boolean;
	tree: StorageNode;
	largeFiles: LargeFileEntry[];
	scannedFiles: number;
	durationMs: number;
}
