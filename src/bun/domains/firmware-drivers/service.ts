/**
 * @file service.ts
 * @description Probes PCI drivers, Secure Boot, and AC power, parses `fwupd` updates, and runs firmware update jobs.
 * @architecture Core service of the firmware-drivers domain slice, coordinating `JobSupervisor`, `PruneDatabase`, `PrivilegeSessionManager`, and `fwupdmgr`.
 * @agent_note Firmware apply requires AC power online and a matching `previewDigest` to guard against stale update metadata.
 */

import { createHash, randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import {
	isJobCancelled,
	type JobSupervisor,
	type PrivilegeSessionManager,
	type PruneDatabase,
} from "#bun/engine/index.ts";
import { type CommandRunner, throwIfAborted } from "#bun/platform/exec.ts";
import { probePowerSupply } from "#bun/platform/probes.ts";
import { AppError } from "#shared/errors.ts";
import type {
	DriverInventoryItem,
	FirmwareAndDriverReport,
	FirmwareUpdateItem,
} from "#shared/schemas/firmware.ts";
import type {
	JobSubmitResult,
	SystemCapabilities,
} from "#shared/schemas/system.ts";

const DEFAULT_SYS_PCI_PATH = "/sys/bus/pci/devices";
const DEFAULT_EFI_VARS_DIR = "/sys/firmware/efi/efivars";
const DEFAULT_SYS_POWER_PATH = "/sys/class/power_supply";

/** Injectable sysfs paths for testing firmware & hardware probes without reading host sysfs. */
export interface FirmwareDriversEnvironment {
	sysPowerPath?: string;
	sysPciPath?: string;
	efiVarsDir?: string;
}

/** Computes a deterministic SHA-256 preview digest for pending firmware update versions. */
export function computeFirmwarePreviewDigest(
	items: ReadonlyArray<{ deviceId: string; version: string }>,
): string {
	return createHash("sha256")
		.update(
			items
				.map((item) => `${item.deviceId}=${item.version}`)
				.sort()
				.join("\n"),
		)
		.digest("hex");
}

function classifyPciCategory(
	pciClassHex: string,
	driver: string,
): DriverInventoryItem["category"] {
	const c = pciClassHex.toLowerCase();
	if (c.startsWith("0x03")) return "gpu";
	if (c.startsWith("0x02")) return "nic";
	if (c.startsWith("0x0403") || c.startsWith("0x0401")) return "audio";
	if (c.startsWith("0x0108") || driver === "nvme") return "nvme";
	return "pci";
}

/**
 * Probes `/sys/bus/pci/devices` uevent files to build a categorized inventory of PCI devices and kernel drivers.
 * @param sysPciPath - Path to the sysfs PCI devices directory.
 * @returns Sorted list of discovered PCI driver inventory items.
 */
export function probePciDrivers(
	sysPciPath = DEFAULT_SYS_PCI_PATH,
): DriverInventoryItem[] {
	if (!existsSync(sysPciPath)) return [];
	const items: DriverInventoryItem[] = [];
	try {
		for (const slot of readdirSync(sysPciPath).sort()) {
			const ueventPath = join(sysPciPath, slot, "uevent");
			if (!existsSync(ueventPath)) continue;
			const raw = readFileSync(ueventPath, "utf8");
			let driver = "unbound";
			let pciClass = "";
			let pciId = slot;
			for (const line of raw.split("\n")) {
				if (line.startsWith("DRIVER=")) driver = line.slice(7).trim();
				else if (line.startsWith("PCI_CLASS="))
					pciClass = `0x${line.slice(10).trim()}`;
				else if (line.startsWith("PCI_ID=")) pciId = line.slice(7).trim();
			}
			const cat = classifyPciCategory(pciClass, driver);
			if (cat === "pci" && driver === "unbound") continue;
			items.push({
				device: `${slot} (${pciId})`,
				category: cat,
				kernelDriver: driver,
				kernelModule: driver !== "unbound" ? driver : undefined,
			});
		}
	} catch {
		return items;
	}
	return items;
}

function probeSecureBoot(efiVarsDir = DEFAULT_EFI_VARS_DIR): boolean | null {
	if (!existsSync(efiVarsDir)) return null;
	try {
		const match = readdirSync(efiVarsDir).find((f) =>
			f.startsWith("SecureBoot-"),
		);
		if (!match) return null;
		const buf = readFileSync(join(efiVarsDir, match));
		if (buf.length >= 5) {
			return buf[buf.length - 1] === 1;
		}
		return null;
	} catch {
		return null;
	}
}

/**
 * Checks whether AC mains power is currently online via sysfs power supply probes.
 * @param sysPowerPath - Path to the sysfs power_supply directory.
 * @returns `true` if AC power is online, otherwise `false`.
 */
export function probeAcPowerOnline(
	sysPowerPath = DEFAULT_SYS_POWER_PATH,
): boolean {
	return probePowerSupply(sysPowerPath).acOnline;
}

/**
 * Parses `fwupdmgr get-updates --json` output into normalized `FirmwareUpdateItem` records.
 * @param rawJson - Raw JSON string from `fwupdmgr`.
 * @returns Array of available firmware updates, or an empty array on parse failure.
 */
export function parseFwupdUpdatesJson(rawJson: string): FirmwareUpdateItem[] {
	try {
		const parsed = JSON.parse(rawJson || "{}") as {
			Devices?: Array<{
				DeviceId?: string;
				Name?: string;
				Vendor?: string;
				Version?: string;
				Flags?: string[];
				Releases?: Array<{
					Version?: string;
					Summary?: string;
					Checksum?: string[];
					Flags?: string[];
				}>;
			}>;
		};
		const updates: FirmwareUpdateItem[] = [];
		for (const dev of parsed.Devices ?? []) {
			const rel = dev.Releases?.[0];
			if (!dev.DeviceId || !rel?.Version) continue;
			const flags = [...(dev.Flags ?? []), ...(rel.Flags ?? [])];
			updates.push({
				deviceId: dev.DeviceId,
				deviceName: dev.Name ?? dev.DeviceId,
				vendor: dev.Vendor ?? "Unknown",
				currentVersion: dev.Version ?? "unknown",
				newVersion: rel.Version,
				releaseSummary: rel.Summary,
				checksum: rel.Checksum?.[0],
				requiresReboot: flags.some((f) => /needs-reboot/i.test(f)),
				isOfflineUpdate: flags.some((f) => /only-offline/i.test(f)),
			});
		}
		return updates;
	} catch {
		return [];
	}
}

/**
 * Manages firmware update checks, hardware driver inventory, and privileged `fwupdmgr` update application.
 */
export class FirmwareDriversService {
	private readonly supervisor: JobSupervisor;
	private readonly db: PruneDatabase;
	private readonly runner: CommandRunner;
	private readonly privilegeSession: PrivilegeSessionManager;
	private readonly getCapabilities: () => SystemCapabilities;
	private readonly env: FirmwareDriversEnvironment;

	constructor(deps: {
		supervisor: JobSupervisor;
		db: PruneDatabase;
		runner: CommandRunner;
		privilegeSession: PrivilegeSessionManager;
		getCapabilities: () => SystemCapabilities;
		env?: FirmwareDriversEnvironment;
	}) {
		this.supervisor = deps.supervisor;
		this.db = deps.db;
		this.runner = deps.runner;
		this.privilegeSession = deps.privilegeSession;
		this.getCapabilities = deps.getCapabilities;
		this.env = deps.env ?? {};
	}

	getCachedReport(): FirmwareAndDriverReport | null {
		return this.db.getLatestScanSnapshot<FirmwareAndDriverReport>(
			"firmware-report",
			"system",
		);
	}

	async probeReportNow(signal?: AbortSignal): Promise<FirmwareAndDriverReport> {
		throwIfAborted(signal, false, "Firmware/drivers probe cancelled");
		const caps = this.getCapabilities();
		const now = Date.now();
		let firmwareUpdates: FirmwareUpdateItem[] = [];

		if (caps.hasFwupd) {
			const res = await this.runner.run(["fwupdmgr", "get-updates", "--json"], {
				timeoutMs: 10_000,
				signal,
			});
			throwIfAborted(signal, res.cancelled, "Firmware/drivers probe cancelled");
			if (res.exitCode === 0) {
				firmwareUpdates = parseFwupdUpdatesJson(res.stdout);
			}
		}

		const sysPciPath = this.env.sysPciPath ?? DEFAULT_SYS_PCI_PATH;
		const efiVarsDir = this.env.efiVarsDir ?? DEFAULT_EFI_VARS_DIR;
		const previewDigest = computeFirmwarePreviewDigest(
			firmwareUpdates.map((u) => ({
				deviceId: u.deviceId,
				version: u.newVersion,
			})),
		);

		const report: FirmwareAndDriverReport = {
			fwupdAvailable: caps.hasFwupd,
			acPowerOnline: probeAcPowerOnline(this.env.sysPowerPath),
			secureBootEnabled: probeSecureBoot(efiVarsDir),
			kernelVersion: release(),
			firmwareUpdates,
			drivers: probePciDrivers(sysPciPath),
			previewDigest,
			lastRefreshedAt: caps.hasFwupd ? now : null,
			inspector: {
				paths: [sysPciPath, efiVarsDir],
				argv: caps.hasFwupd ? ["fwupdmgr", "get-updates", "--json"] : [],
				accountingBasis: "repo-reported",
				timestamp: now,
			},
		};

		throwIfAborted(signal, false, "Firmware/drivers probe cancelled");
		this.db.saveScanSnapshot(
			"firmware-report",
			"system",
			report,
			0,
			firmwareUpdates.length,
			0,
			now,
		);
		return report;
	}

	startCheck(refreshLvfs = false): JobSubmitResult {
		const caps = this.getCapabilities();
		return this.supervisor.submit({
			domain: "firmware-drivers",
			kind: "firmware_check",
			lane: "probe",
			lockScope: "fwupd",
			dedupeKey: `fw:check:${refreshLvfs ? "lvfs" : "cached"}`,
			argvPreview: refreshLvfs
				? ["fwupdmgr", "refresh", "--force"]
				: ["fwupdmgr", "get-updates", "--json"],
			run: async (ctx) => {
				ctx.setPhase("preparing", "immediate");
				if (refreshLvfs && caps.hasFwupd) {
					await this.privilegeSession.executeForJob("firmware", ctx, {
						action: "fwupd_refresh",
					});
				}
				const report = await this.probeReportNow(ctx.signal);
				ctx.log(
					"meta",
					`Firmware/Drivers check: ${report.firmwareUpdates.length} update(s), ${report.drivers.length} driver(s)`,
				);
				ctx.setProgress(100);
			},
		});
	}

	startApply(
		deviceIds: string[],
		opts: {
			expectedVersions?: Record<string, string>;
			previewDigest?: string;
		} = {},
	): JobSubmitResult {
		if (deviceIds.length === 0) {
			throw new AppError(
				"ValidationError",
				"Select at least one firmware device",
			);
		}

		const normalizedIds: string[] = [];
		for (const rawId of deviceIds) {
			const id = typeof rawId === "string" ? rawId.trim() : "";
			if (!id) {
				throw new AppError(
					"ValidationError",
					"Firmware device ID must be a non-empty string",
				);
			}
			normalizedIds.push(id);
		}
		const uniqueDeviceIds = [...new Set(normalizedIds)];

		const cached = this.getCachedReport();
		const resolvedExpectedVersions: Record<string, string> = {};
		const digestEntries: Array<{ deviceId: string; version: string }> = [];
		for (const id of uniqueDeviceIds) {
			const rawProvided =
				opts.expectedVersions && Object.hasOwn(opts.expectedVersions, id)
					? opts.expectedVersions[id]
					: undefined;
			const provided =
				typeof rawProvided === "string" ? rawProvided.trim() : "";
			const version =
				provided ||
				cached?.firmwareUpdates
					.find((u) => u.deviceId === id)
					?.newVersion.trim() ||
				"";
			if (!version) {
				throw new AppError(
					"ValidationError",
					`Missing expected firmware version for device '${id}'`,
				);
			}
			resolvedExpectedVersions[id] = version;
			digestEntries.push({ deviceId: id, version });
		}

		if (!probeAcPowerOnline(this.env.sysPowerPath)) {
			throw new AppError(
				"AcRequired",
				"Connect AC power before applying firmware updates",
			);
		}

		const digest =
			opts.previewDigest ?? computeFirmwarePreviewDigest(digestEntries);

		return this.supervisor.submit({
			domain: "firmware-drivers",
			kind: "firmware_apply",
			lane: "mutation",
			lockScope: "fwupd",
			dedupeKey: `fw:apply:${[...uniqueDeviceIds].sort().join(",")}`,
			argvPreview: ["fwupdmgr", "update", ...uniqueDeviceIds, "-y"],
			run: async (ctx) => {
				const now = Date.now();
				try {
					const result = await this.privilegeSession.executeForJob(
						"firmware",
						ctx,
						{
							action: "fwupd_update",
							params: {
								device_ids: uniqueDeviceIds,
								expected_versions: resolvedExpectedVersions,
								preview_digest: digest,
							},
						},
					);
					ctx.markCommitted?.();

					const isNoOp =
						result?.noOp === true ||
						(result?.noOp !== false && result?.exitCode === 2);

					if (isNoOp) {
						ctx.log(
							"meta",
							`No firmware updates applied for ${uniqueDeviceIds.length} device(s) (no-op)`,
						);
					}

					this.recordApplyHistory(ctx.jobId, uniqueDeviceIds, now, {
						status: "succeeded",
						summary: isNoOp
							? `No firmware updates applied for ${uniqueDeviceIds.length} device(s) (no-op)`
							: `Applied firmware update(s) for ${uniqueDeviceIds.length} device(s)`,
					});

					ctx.setProgress(100);
				} catch (err) {
					const isCancelled =
						isJobCancelled(ctx, err) ||
						(err instanceof Error && err.name === "AbortError");
					const reason = err instanceof Error ? err.message : String(err);

					try {
						this.recordApplyHistory(ctx.jobId, uniqueDeviceIds, now, {
							status: isCancelled ? "cancelled" : "failed",
							summary: isCancelled
								? `Cancelled firmware update(s) for ${uniqueDeviceIds.length} device(s)`
								: `Failed firmware update(s) for ${uniqueDeviceIds.length} device(s): ${reason}`,
						});
					} catch {
						// Best-effort history recording must not mask the original error.
					}
					throw err;
				}
			},
		});
	}

	private recordApplyHistory(
		jobId: string,
		deviceIds: string[],
		timestamp: number,
		outcome: {
			status: "succeeded" | "failed" | "cancelled";
			summary: string;
		},
	): void {
		this.db.recordActionHistory({
			id: `act_${randomUUID().slice(0, 12)}`,
			jobId,
			domain: "firmware-drivers",
			actionType: "fwupd_update",
			summary: outcome.summary,
			bytesDelta: 0,
			rollbackRef: null,
			inspector: {
				paths: deviceIds,
				argv: ["fwupdmgr", "update", ...deviceIds, "-y", "--no-reboot-check"],
				accountingBasis: "repo-reported",
				timestamp,
				jobId,
			},
			status: outcome.status,
			createdAt: timestamp,
		});
	}
}
