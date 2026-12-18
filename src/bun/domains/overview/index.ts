/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the overview domain slice.
 * @architecture Domain entry point wiring `OverviewService` to `#shared/rpc.ts` handlers; `overview` is the only domain permitted to import sibling public barrels.
 * @agent_note Keep sibling coupling strictly through narrow port interfaces defined in `service.ts`.
 */

import { ok, toRpcError } from "#shared/errors.ts";
import type { PruneRequestHandlers } from "#shared/rpc.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import {
	type OverviewCleanerPort,
	type OverviewEnvironment,
	type OverviewFirmwarePort,
	OverviewService,
	type OverviewServiceDeps,
	type OverviewStoragePort,
	type OverviewTelemetryPort,
	type OverviewUpdatesPort,
} from "./service";

export {
	type OverviewCleanerPort,
	type OverviewEnvironment,
	type OverviewFirmwarePort,
	OverviewService,
	type OverviewServiceDeps,
	type OverviewStoragePort,
	type OverviewTelemetryPort,
	type OverviewUpdatesPort,
};

export type OverviewRpcHandlers = PruneRequestHandlers<
	| "getCachedOverview"
	| "getLatestOneTapReport"
	| "startSmartScan"
	| "startOneTapOptimize"
>;

/** Creates the overview domain slice coordinating Smart Scan and One-Tap Optimization across sibling ports. */
export function createOverviewSlice(
	deps: OverviewServiceDeps,
): OverviewService {
	return new OverviewService(deps);
}

/** Creates RPC request handlers backed by `OverviewService`. */
export function createOverviewHandlers(
	overview: OverviewService,
	getCapabilities: () => SystemCapabilities,
): OverviewRpcHandlers {
	return {
		getCachedOverview: async () => {
			try {
				return ok(overview.getCachedOverview());
			} catch (error) {
				return toRpcError(error);
			}
		},
		getLatestOneTapReport: async () => {
			try {
				return ok(overview.getLatestOneTapReport());
			} catch (error) {
				return toRpcError(error);
			}
		},
		startSmartScan: async () => {
			try {
				return ok(overview.startSmartScan(getCapabilities()));
			} catch (error) {
				return toRpcError(error);
			}
		},
		startOneTapOptimize: async () => {
			try {
				return ok(overview.startOneTapOptimize(getCapabilities()));
			} catch (error) {
				return toRpcError(error);
			}
		},
	};
}
