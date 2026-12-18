/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the cleaner domain slice.
 * @architecture Domain entry point wiring `CleanerService` to `#shared/rpc.ts` handlers while hiding internal adapters.
 * @agent_note Sibling domains (except `overview`) must never import this file; only export public service/type/handler symbols here.
 */

import type {
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
	TrashService,
} from "#bun/engine/index.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the cleaner domain slice.
 * @architecture Domain entry point wiring `CleanerService` to `#shared/rpc.ts` handlers while hiding internal adapters.
 * @agent_note Sibling domains (except `overview`) must never import this file; only export public service/type/handler symbols here.
 */

import type { CommandRunner } from "#bun/platform/exec.ts";
import { ok, toRpcError } from "#shared/errors.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the cleaner domain slice.
 * @architecture Domain entry point wiring `CleanerService` to `#shared/rpc.ts` handlers while hiding internal adapters.
 * @agent_note Sibling domains (except `overview`) must never import this file; only export public service/type/handler symbols here.
 */

import type { PruneRequestHandlers } from "#shared/rpc.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the cleaner domain slice.
 * @architecture Domain entry point wiring `CleanerService` to `#shared/rpc.ts` handlers while hiding internal adapters.
 * @agent_note Sibling domains (except `overview`) must never import this file; only export public service/type/handler symbols here.
 */

import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { CleanerService } from "./service";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the cleaner domain slice.
 * @architecture Domain entry point wiring `CleanerService` to `#shared/rpc.ts` handlers while hiding internal adapters.
 * @agent_note Sibling domains (except `overview`) must never import this file; only export public service/type/handler symbols here.
 */

import type { CleanerEnvironment } from "./types";

export { CleanerService, planSafeTargets } from "./service";
export type { CleanerEnvironment } from "./types";

export type CleanerRpcHandlers = PruneRequestHandlers<
	"getCleanupPreview" | "startCleanupPreview" | "startCleanupApply"
>;

/** Creates the cleaner domain slice wired to the job supervisor, database, runner, and privilege session. */
export function createCleanerSlice(deps: {
	supervisor: JobSupervisor;
	db: PruneDatabase;
	runner: CommandRunner;
	privilegeSession: PrivilegeSessionManager;
	trashService: TrashService;
	getCapabilities: () => SystemCapabilities;
	env?: CleanerEnvironment;
}): CleanerService {
	return new CleanerService(deps);
}

/** Creates RPC request handlers backed by `CleanerService`. */
export function createCleanerHandlers(
	cleaner: CleanerService,
): CleanerRpcHandlers {
	return {
		getCleanupPreview: async () => {
			try {
				return ok(cleaner.getLatestPreview());
			} catch (error) {
				return toRpcError(error);
			}
		},
		startCleanupPreview: async () => {
			try {
				return ok(cleaner.startPreview());
			} catch (error) {
				return toRpcError(error);
			}
		},
		startCleanupApply: async ({
			targetIds,
			expectedHash,
			confirmHighFriction,
			confirmLargeCrossFs,
		}) => {
			try {
				return ok(
					cleaner.startApply(targetIds, {
						expectedHash,
						confirmHighFriction,
						confirmLargeCrossFs,
					}),
				);
			} catch (error) {
				return toRpcError(error);
			}
		},
	};
}
