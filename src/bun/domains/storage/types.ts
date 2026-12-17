import type { Dirent, Stats } from "node:fs";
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
	realpath?: (path: string) => Promise<string>;
	lstat?: (path: string) => Promise<Stats>;
	readdir?: (path: string, opts: { withFileTypes: true }) => Promise<Dirent[]>;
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
