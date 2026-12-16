import type { AccountingBasis, InspectorMetadata } from "./system";

export interface BtrfsSubvolumeEntry {
	id: number;
	path: string;
	isSnapshot: boolean;
	isReadOnly: boolean;
	exclusiveBytes?: number | null;
}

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

export interface StorageTreeDeltaEvent {
	jobId: string;
	rootPath: string;
	scannedFiles: number;
	scannedBytes: number;
	eaccesCount: number;
	partialTree: StorageNode;
	isFinal: boolean;
}
