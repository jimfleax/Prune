import type {
	JobSupervisor,
	PrivilegeSessionManager,
	PruneDatabase,
} from "#bun/engine/index.ts";
import type { CommandRunner } from "#bun/platform/exec.ts";
import { ok, toRpcError } from "#shared/errors.ts";
import type { PruneRequestHandlers } from "#shared/rpc.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";
import {
	computeFirmwarePreviewDigest,
	type FirmwareDriversEnvironment,
	FirmwareDriversService,
	parseFwupdUpdatesJson,
	probeAcPowerOnline,
	probePciDrivers,
	probeSecureBoot,
} from "./service";

export {
	computeFirmwarePreviewDigest,
	type FirmwareDriversEnvironment,
	FirmwareDriversService,
	parseFwupdUpdatesJson,
	probeAcPowerOnline,
	probePciDrivers,
	probeSecureBoot,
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
