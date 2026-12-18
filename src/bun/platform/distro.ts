/**
 * @file distro.ts
 * @description Probes Linux distribution identity, package managers, snapshot tools, Polkit agent, and privileged helper installation state.
 * @architecture Platform-layer probe in `src/bun/platform/` using `CommandRunner`, `mounts.ts`, and `helper-assets.ts`; injected with `CapabilityProbeDeps` for testing.
 * @agent_note Never import `engine/` or `domains/` here; helper verification enforces strict root ownership (`uid=0`, `gid=0`, no group/world write bits).
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { access, readdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
	DistroFamily,
	MountInfoEntry,
	PackageManagerId,
	SnapshotToolId,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import type { CommandRunner } from "./exec";
import {
	EMBEDDED_HELPER_ASSETS,
	HELPER_CORE_PATH,
	HELPER_FIRMWARE_PATH,
	HELPER_SESSION_PATH,
	POLKIT_POLICY_PATH,
} from "./helper-assets";
import { readSystemMounts } from "./mounts";

interface OsReleaseInfo {
	id: string;
	name: string;
	idLike: string;
}

export interface FileStatResult {
	isFile: boolean;
	uid: number;
	gid: number;
	mode: number;
}

/** Injectable filesystem and probe dependencies for unit-testing capability detection. */
export interface CapabilityProbeDeps {
	readOsRelease?: () => Promise<string>;
	readMountInfo?: () => Promise<string>;
	pathExists?: (path: string) => Promise<boolean>;
	statFile?: (path: string) => Promise<FileStatResult | null>;
	checkImmutable?: () => Promise<{ isImmutable: boolean; reason?: string }>;
	checkHelperInstalled?: () => Promise<{
		installed: boolean;
		upToDate?: boolean;
		outdatedFiles?: string[];
		path?: string;
	}>;
	checkPolkitAgent?: () => Promise<boolean>;
	checkSnapshotTools?: () => Promise<SnapshotToolId[]>;
}

export {
	HELPER_CORE_PATH,
	HELPER_FIRMWARE_PATH,
	HELPER_SESSION_PATH,
	POLKIT_POLICY_PATH,
};

async function defaultPathExists(path: string): Promise<boolean> {
	try {
		await access(path, constants.F_OK);
		return true;
	} catch {
		return false;
	}
}

async function defaultStatFile(path: string): Promise<FileStatResult | null> {
	try {
		const st = await stat(path);
		return {
			isFile: st.isFile(),
			uid: st.uid,
			gid: st.gid,
			mode: st.mode,
		};
	} catch {
		return null;
	}
}

async function defaultCheckImmutable(
	pathExists: (path: string) => Promise<boolean>,
	mounts: MountInfoEntry[],
): Promise<{ isImmutable: boolean; reason?: string }> {
	if (await pathExists("/run/ostree-booted")) {
		return {
			isImmutable: true,
			reason: "OSTree / immutable root detected (/run/ostree-booted)",
		};
	}
	if (await pathExists("/etc/NIXOS")) {
		return {
			isImmutable: true,
			reason: "NixOS declarative system detected (/etc/NIXOS)",
		};
	}
	const usrMount =
		mounts.find((m) => m.mountPoint === "/usr") ??
		mounts.find((m) => m.mountPoint === "/");
	if (usrMount?.isReadOnly) {
		return {
			isImmutable: true,
			reason: `Read-only ${usrMount.mountPoint} mount detected`,
		};
	}
	return { isImmutable: false };
}

function isStrictRootOwned(
	st: FileStatResult | null,
	requireExecutable: boolean,
): boolean {
	if (!st?.isFile) return false;
	if (st.uid !== 0 || st.gid !== 0) return false;
	// Forbid group/world write bits (must be 0755 or 0644, never 0777/0666).
	if ((st.mode & 0o022) !== 0) return false;
	if (requireExecutable) {
		return (st.mode & 0o111) !== 0;
	}
	return (st.mode & 0o444) !== 0;
}

async function defaultReadFileText(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch {
		return null;
	}
}

export async function verifyInstalledHelperFiles(
	statFile: (path: string) => Promise<FileStatResult | null> = defaultStatFile,
	readFileText?: (path: string) => Promise<string | null>,
): Promise<{
	installed: boolean;
	upToDate: boolean;
	outdatedFiles: string[];
	path?: string;
}> {
	const stats = await Promise.all(
		EMBEDDED_HELPER_ASSETS.map((asset) => statFile(asset.targetPath)),
	);

	const allRootOwned = stats.every((st, idx) =>
		isStrictRootOwned(
			st,
			EMBEDDED_HELPER_ASSETS[idx]?.requireExecutable ?? false,
		),
	);
	if (!allRootOwned) {
		return { installed: false, upToDate: false, outdatedFiles: [] };
	}

	const reader =
		readFileText ?? (statFile === defaultStatFile ? defaultReadFileText : null);
	if (!reader) {
		return {
			installed: true,
			upToDate: true,
			outdatedFiles: [],
			path: HELPER_SESSION_PATH,
		};
	}

	const outdatedFiles: string[] = [];
	const contents = await Promise.all(
		EMBEDDED_HELPER_ASSETS.map((asset) => reader(asset.targetPath)),
	);
	for (let i = 0; i < EMBEDDED_HELPER_ASSETS.length; i += 1) {
		const asset = EMBEDDED_HELPER_ASSETS[i];
		const text = contents[i];
		if (!asset) continue;
		const digest =
			text === null || text === undefined
				? null
				: createHash("sha256").update(text, "utf8").digest("hex");
		if (digest !== asset.sha256) {
			outdatedFiles.push(asset.targetPath);
		}
	}

	return {
		installed: true,
		upToDate: outdatedFiles.length === 0,
		outdatedFiles,
		path: HELPER_SESSION_PATH,
	};
}

async function defaultCheckPolkitAgent(
	runner: CommandRunner,
): Promise<boolean> {
	if (!runner.hasBinary("pkexec") || !runner.hasBinary("pgrep")) return false;
	const uid = typeof process.getuid === "function" ? process.getuid() : null;
	const uidArgs = uid !== null ? ["-u", String(uid)] : [];

	const knownAgents = [
		"polkit-gnome-authentication-agent-1",
		"polkit-kde-authentication-agent-1",
		"hyprpolkitagent",
		"soteria",
		"polkit-dumb-agent",
		"pantheon-agent-polkit",
		"cosmic-osd",
		"polkit-mate-authentication-agent-1",
		"ukui-polkit",
		"lxqt-policykit-agent",
		"mate-polkit",
		"xfce-polkit",
		"polkit-agent-helper-1",
	];
	const res = await runner.run(
		["pgrep", ...uidArgs, "-f", knownAgents.join("|")],
		{
			timeoutMs: 1000,
		},
	);
	if (res.exitCode === 0) return true;

	// GNOME Shell and KDE Plasma embed Polkit agents inside gnome-shell / plasmashell.
	const deRes = await runner.run(
		["pgrep", ...uidArgs, "-x", "gnome-shell|plasmashell"],
		{
			timeoutMs: 1000,
		},
	);
	return deRes.exitCode === 0;
}

async function defaultCheckSnapshotTools(
	runner: CommandRunner,
	pathExists: (path: string) => Promise<boolean>,
): Promise<{ tools: SnapshotToolId[]; snapperConfig: string | null }> {
	const tools: SnapshotToolId[] = [];
	let snapperConfig: string | null = null;
	if (runner.hasBinary("snapper")) {
		const res = await runner.run(
			["snapper", "--no-dbus", "list-configs", "--columns", "config"],
			{ timeoutMs: 1500 },
		);
		const configs =
			res.exitCode === 0
				? res.stdout
						.split("\n")
						.map((l) => l.trim())
						.filter(
							(l) => l.length > 0 && !/^Config$/i.test(l) && !/^-+$/.test(l),
						)
				: [];
		if (configs.length > 0) {
			tools.push("snapper");
			snapperConfig = configs.includes("root") ? "root" : (configs[0] ?? null);
		} else if (await pathExists("/etc/snapper/configs/root")) {
			tools.push("snapper");
			snapperConfig = "root";
		}
	}
	if (
		runner.hasBinary("timeshift") &&
		(await pathExists("/etc/timeshift/timeshift.json"))
	) {
		tools.push("timeshift");
	}
	return { tools, snapperConfig };
}

export async function checkNetworkOnline(): Promise<boolean> {
	try {
		const ifaces = await readdir("/sys/class/net");
		for (const iface of ifaces) {
			if (iface === "lo" || iface.startsWith("veth") || iface === "docker0") {
				continue;
			}
			try {
				const state = (
					await readFile(join("/sys/class/net", iface, "operstate"), "utf8")
				).trim();
				if (state === "up") return true;
			} catch {
				// Ignore unreadable interface operstate files.
			}
		}
		return false;
	} catch {
		return true;
	}
}

function parseOsRelease(raw: string): OsReleaseInfo {
	const map = new Map<string, string>();
	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith("#")) continue;
		const eq = trimmed.indexOf("=");
		if (eq === -1) continue;
		const key = trimmed.slice(0, eq);
		const value = trimmed.slice(eq + 1).replace(/^["']|["']$/g, "");
		map.set(key, value);
	}
	return {
		id: map.get("ID") ?? "linux",
		name: map.get("PRETTY_NAME") ?? map.get("NAME") ?? "Linux",
		idLike: map.get("ID_LIKE") ?? "",
	};
}

function classifyDistroFamily(id: string, idLike: string): DistroFamily {
	const tokens = `${id} ${idLike}`.toLowerCase();
	if (tokens.includes("fedora") || tokens.includes("rhel")) return "fedora";
	if (tokens.includes("debian") || tokens.includes("ubuntu")) return "debian";
	if (tokens.includes("arch")) return "arch";
	if (tokens.includes("suse")) return "suse";
	return "unknown";
}

export async function probeSystemCapabilities(
	runner: CommandRunner,
	deps: CapabilityProbeDeps = {},
): Promise<SystemCapabilities> {
	const readOsRelease =
		deps.readOsRelease ?? (() => readFile("/etc/os-release", "utf8"));
	const pathExists = deps.pathExists ?? defaultPathExists;

	let osInfo: OsReleaseInfo = { id: "linux", name: "Linux", idLike: "" };
	try {
		osInfo = parseOsRelease(await readOsRelease());
	} catch {
		// Fall back to defaults when /etc/os-release is unavailable.
	}

	const packageManagers: PackageManagerId[] = [];
	if (runner.hasBinary("dnf5") || runner.hasBinary("dnf")) {
		packageManagers.push("dnf");
	}
	if (runner.hasBinary("apt-get")) {
		packageManagers.push("apt");
	}
	if (runner.hasBinary("pacman")) {
		packageManagers.push("pacman");
	}
	if (runner.hasBinary("flatpak")) {
		packageManagers.push("flatpak");
	}
	if (runner.hasBinary("zypper")) {
		packageManagers.push("zypper");
	}
	if (runner.hasBinary("snap")) {
		packageManagers.push("snap");
	}

	const mountResult = await readSystemMounts(deps.readMountInfo);
	const allMounts = [...mountResult.mounts, ...mountResult.excludedMounts];

	const [
		immutable,
		helper,
		hasSystemd,
		hasPolkitAgent,
		snapshotInfo,
		networkOnline,
	] = await Promise.all([
		deps.checkImmutable
			? deps.checkImmutable()
			: defaultCheckImmutable(pathExists, allMounts),
		deps.checkHelperInstalled
			? deps.checkHelperInstalled()
			: verifyInstalledHelperFiles(deps.statFile),
		pathExists("/run/systemd/system"),
		deps.checkPolkitAgent
			? deps.checkPolkitAgent()
			: defaultCheckPolkitAgent(runner),
		deps.checkSnapshotTools
			? deps.checkSnapshotTools().then((tools) => ({
					tools,
					snapperConfig: tools.includes("snapper") ? "root" : null,
				}))
			: defaultCheckSnapshotTools(runner, pathExists),
		checkNetworkOnline(),
	]);

	return {
		distroId: osInfo.id,
		distroName: osInfo.name,
		distroFamily: classifyDistroFamily(osInfo.id, osInfo.idLike),
		packageManagers,
		snapshotTools: snapshotInfo.tools,
		snapperConfig: snapshotInfo.snapperConfig,
		networkOnline,
		isImmutableOs: immutable.isImmutable,
		immutableReason: immutable.reason,
		hasSystemd,
		hasPolkitAgent,
		hasHelperInstalled: helper.installed,
		helperUpToDate: helper.installed ? (helper.upToDate ?? true) : false,
		outdatedHelperFiles: helper.outdatedFiles ?? [],
		helperPath: helper.path,
		hasFwupd: runner.hasBinary("fwupdmgr"),
		hasPkexec: runner.hasBinary("pkexec"),
		hasJournalctl: runner.hasBinary("journalctl"),
		hasSensors: runner.hasBinary("sensors"),
		mounts: mountResult.mounts,
		excludedMounts: mountResult.excludedMounts,
	};
}
