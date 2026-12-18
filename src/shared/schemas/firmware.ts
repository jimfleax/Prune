/**
 * @file firmware.ts
 * @description Shared DTOs for LVFS firmware updates and kernel driver inventory reporting.
 * @architecture Shared schema in `src/shared/schemas/` consumed by `src/bun/domains/firmware-drivers/` and `src/mainview/features/firmware-drivers/`.
 * @agent_note Keep fields serializable and free of backend-only fwupd/sysfs types.
 */

import type { InspectorMetadata } from "./system";

/** Pending firmware update entry discovered via `fwupdmgr`. */
export interface FirmwareUpdateItem {
	deviceId: string;
	deviceName: string;
	vendor: string;
	currentVersion: string;
	newVersion: string;
	releaseSummary?: string;
	checksum?: string;
	requiresReboot: boolean;
	isOfflineUpdate: boolean;
}

/** Hardware device and bound kernel driver/module entry. */
export interface DriverInventoryItem {
	device: string;
	category: "gpu" | "nic" | "audio" | "nvme" | "pci";
	kernelDriver: string;
	kernelModule?: string;
}

/** Combined firmware update availability, power/Secure Boot state, and driver inventory. */
export interface FirmwareAndDriverReport {
	fwupdAvailable: boolean;
	acPowerOnline: boolean;
	secureBootEnabled: boolean | null;
	kernelVersion: string;
	firmwareUpdates: FirmwareUpdateItem[];
	drivers: DriverInventoryItem[];
	previewDigest?: string;
	lastRefreshedAt: number | null;
	inspector: InspectorMetadata;
}
