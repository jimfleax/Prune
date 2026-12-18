/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the updates domain slice.
 * @architecture Domain entry point wiring `UpdatesService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `parsers.ts` internal.
 */

import type {
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
} from "#bun/engine/index.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the updates domain slice.
 * @architecture Domain entry point wiring `UpdatesService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `parsers.ts` internal.
 */

import type { CommandRunner } from "#bun/platform/exec.ts";
import { ok, toRpcError } from "#shared/errors.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the updates domain slice.
 * @architecture Domain entry point wiring `UpdatesService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `parsers.ts` internal.
 */

import type { PruneRequestHandlers } from "#shared/rpc.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the updates domain slice.
 * @architecture Domain entry point wiring `UpdatesService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `parsers.ts` internal.
 */

import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { type UpdatesEnvironment, UpdatesService } from "./service";

export {
	type OneTapUpdateEligibility,
	type UpdatesEnvironment,
	UpdatesService,
} from "./service";

export type UpdatesRpcHandlers = PruneRequestHandlers<
	"getUpdatesSummary" | "startUpdateCheck" | "startUpdateApply"
>;

/** Creates the updates domain slice wired to the job supervisor, database, runner, and privilege session. */
export function createUpdatesSlice(deps: {
	supervisor: JobSupervisor;
	db: PruneDatabase;
	runner: CommandRunner;
	privilegeSession: PrivilegeSessionManager;
	getCapabilities: () => SystemCapabilities;
	env?: UpdatesEnvironment;
}): UpdatesService {
	return new UpdatesService(deps);
}

/** Creates RPC request handlers backed by `UpdatesService`. */
export function createUpdatesHandlers(
	updates: UpdatesService,
): UpdatesRpcHandlers {
	return {
		getUpdatesSummary: async () => {
			try {
				return ok(updates.getCachedSummary());
			} catch (error) {
				return toRpcError(error);
			}
		},
		startUpdateCheck: async ({ refresh } = {}) => {
			try {
				return ok(updates.startCheck(refresh));
			} catch (error) {
				return toRpcError(error);
			}
		},
		startUpdateApply: async (opts) => {
			try {
				return ok(updates.startApply(opts));
			} catch (error) {
				return toRpcError(error);
			}
		},
	};
}
