import type { InspectorMetadata } from "./system";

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

export interface DriverInventoryItem {
	device: string;
	category: "gpu" | "nic" | "audio" | "nvme" | "pci";
	kernelDriver: string;
	kernelModule?: string;
}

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
