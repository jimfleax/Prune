/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the storage domain slice.
 * @architecture Canonical domain entry point wiring `StorageService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `scanner.ts` and `types.ts` internal.
 */

import type {
	EngineEventBus,
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	TrashService,
} from "#bun/engine/index.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the storage domain slice.
 * @architecture Canonical domain entry point wiring `StorageService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `scanner.ts` and `types.ts` internal.
 */

import type { CommandRunner } from "#bun/platform/exec.ts";
import { ok, toRpcError } from "#shared/errors.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the storage domain slice.
 * @architecture Canonical domain entry point wiring `StorageService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `scanner.ts` and `types.ts` internal.
 */

import type { PruneRequestHandlers } from "#shared/rpc.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the storage domain slice.
 * @architecture Canonical domain entry point wiring `StorageService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `scanner.ts` and `types.ts` internal.
 */

import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { StorageService } from "./service";

export { StorageService } from "./service";

export type StorageRpcHandlers = PruneRequestHandlers<
	| "getLatestStorageInsights"
	| "inspectBtrfsSubvolumes"
	| "revealInFileManager"
	| "startStorageScan"
	| "stageStoragePaths"
>;

/** Creates the storage domain slice wired to the job supervisor, database, and trash service. */
export function createStorageSlice(deps: {
	supervisor: JobSupervisor;
	db: PruneDatabase;
	bus: EngineEventBus;
	privilegeSession: PrivilegeSessionManager;
	trashService: TrashService;
	getCapabilities: () => SystemCapabilities;
	runner?: CommandRunner;
}): StorageService {
	return new StorageService(deps);
}

/** Creates RPC request handlers backed by `StorageService`. */
export function createStorageHandlers(
	storage: StorageService,
): StorageRpcHandlers {
	return {
		getLatestStorageInsights: async ({ rootPath }) => {
			try {
				return ok(storage.getLatestInsights(rootPath));
			} catch (error) {
				return toRpcError(error);
			}
		},
		inspectBtrfsSubvolumes: async ({ mountPath } = {}) => {
			try {
				return ok(await storage.inspectBtrfsSubvolumes(mountPath));
			} catch (error) {
				return toRpcError(error);
			}
		},
		revealInFileManager: async ({ path }) => {
			try {
				return ok(await storage.revealInFileManager(path));
			} catch (error) {
				return toRpcError(error);
			}
		},
		startStorageScan: async ({ rootPath, basis, allowManualFuse }) => {
			try {
				return ok(storage.startScan(rootPath, basis, allowManualFuse));
			} catch (error) {
				return toRpcError(error);
			}
		},
		stageStoragePaths: async ({ paths, confirmLargeCrossFs }) => {
			try {
				return ok(storage.stagePaths(paths, confirmLargeCrossFs));
			} catch (error) {
				return toRpcError(error);
			}
		},
	};
}
