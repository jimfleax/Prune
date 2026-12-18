/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the firmware-drivers domain slice.
 * @architecture Domain entry point wiring `FirmwareDriversService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; only expose public service, probe, and handler symbols here.
 */

import type {
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
} from "#bun/engine/index.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the firmware-drivers domain slice.
 * @architecture Domain entry point wiring `FirmwareDriversService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; only expose public service, probe, and handler symbols here.
 */

import type { CommandRunner } from "#bun/platform/exec.ts";
import { ok, toRpcError } from "#shared/errors.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the firmware-drivers domain slice.
 * @architecture Domain entry point wiring `FirmwareDriversService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; only expose public service, probe, and handler symbols here.
 */

import type { PruneRequestHandlers } from "#shared/rpc.ts";
/**
 * @file index.ts
 * @description Public barrel and RPC handler factory for the firmware-drivers domain slice.
 * @architecture Domain entry point wiring `FirmwareDriversService` to `#shared/rpc.ts` handlers.
 * @agent_note Sibling domains (except `overview`) must never import this file; only expose public service, probe, and handler symbols here.
 */

import type { SystemCapabilities } from "#shared/schemas/system.ts";
import {
	computeFirmwarePreviewDigest,
	type FirmwareDriversEnvironment,
	FirmwareDriversService,
	parseFwupdUpdatesJson,
	probeAcPowerOnline,
	probePciDrivers,
} from "./service";

export {
	computeFirmwarePreviewDigest,
	type FirmwareDriversEnvironment,
	FirmwareDriversService,
	parseFwupdUpdatesJson,
	probeAcPowerOnline,
	probePciDrivers,
};

export type FirmwareDriversRpcHandlers = PruneRequestHandlers<
	"getFirmwareReport" | "startFirmwareCheck" | "startFirmwareApply"
>;

/** Creates the firmware & drivers domain slice wired to the job supervisor and privilege session. */
export function createFirmwareDriversSlice(deps: {
	supervisor: JobSupervisor;
	db: PruneDatabase;
	runner: CommandRunner;
	privilegeSession: PrivilegeSessionManager;
	getCapabilities: () => SystemCapabilities;
	env?: FirmwareDriversEnvironment;
}): FirmwareDriversService {
	return new FirmwareDriversService(deps);
}

/** Creates RPC request handlers backed by `FirmwareDriversService`. */
export function createFirmwareDriversHandlers(
	firmware: FirmwareDriversService,
): FirmwareDriversRpcHandlers {
	return {
		getFirmwareReport: async () => {
			try {
				return ok(firmware.getCachedReport());
			} catch (error) {
				return toRpcError(error);
			}
		},
		startFirmwareCheck: async ({ refreshLvfs } = {}) => {
			try {
				return ok(firmware.startCheck(refreshLvfs));
			} catch (error) {
				return toRpcError(error);
			}
		},
		startFirmwareApply: async ({
			deviceIds,
			expectedVersions,
			previewDigest,
		}) => {
			try {
				return ok(
					firmware.startApply(deviceIds, {
						expectedVersions,
						previewDigest,
					}),
				);
			} catch (error) {
				return toRpcError(error);
			}
		},
	};
}
