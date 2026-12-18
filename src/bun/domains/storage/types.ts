/**
 * @file types.ts
 * @description Internal TypeScript interfaces for storage scanner options and scan output.
 * @architecture Domain-local type definitions shared between `scanner.ts` and `service.ts`.
 * @agent_note Keep RPC-facing storage DTOs in `src/shared/schemas/storage.ts`; this file is for backend-internal types only.
 */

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
