/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the telemetry domain slice.
 * @architecture Domain entry point wiring `TelemetryService` to `#shared/rpc.ts` handlers and exposing `classifyDiskFreeSeverity`.
 * @agent_note Sibling domains (except `overview`) must never import this file; keep `probes.ts` internal.
 */

import type { EngineEventBus, PruneDatabase } from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import { ok, toRpcError } from "#shared/errors.ts";
import type { PruneRequestHandlers } from "#shared/rpc.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import { classifyDiskFreeSeverity } from "./probes";
import { type TelemetryCadence, TelemetryService } from "./service";
import type { TelemetryFs } from "./types";

export {
	classifyDiskFreeSeverity,
	type TelemetryCadence,
	type TelemetryFs,
	TelemetryService,
};

export type TelemetryRpcHandlers = PruneRequestHandlers<
	"getTelemetryHistory" | "setTelemetryCadence"
>;

/** Creates the telemetry domain slice wired to the database, event bus, and runner. */
export function createTelemetrySlice(deps: {
	db: PruneDatabase;
	bus: EngineEventBus;
	runner: CommandRunner;
	getCapabilities: () => SystemCapabilities;
	fs?: TelemetryFs;
	now?: () => number;
	systemdRefreshMs?: number;
}): TelemetryService {
	return new TelemetryService(deps);
}

/** Creates RPC request handlers backed by `TelemetryService`. */
export function createTelemetryHandlers(
	telemetry: TelemetryService,
	opts?: { onCadenceChanged?: (cadence: TelemetryCadence) => void },
): TelemetryRpcHandlers {
	return {
		getTelemetryHistory: async ({ window }) => {
			try {
				return ok(telemetry.getHistory(window));
			} catch (error) {
				return toRpcError(error);
			}
		},
		setTelemetryCadence: async ({ cadence }) => {
			try {
				opts?.onCadenceChanged?.(cadence);
				telemetry.setCadence(cadence);
				return ok({ cadence });
			} catch (error) {
				return toRpcError(error);
			}
		},
	};
}
