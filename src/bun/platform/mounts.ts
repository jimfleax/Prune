/**
 * @file mounts.ts
 * @description Parses `/proc/self/mountinfo` and classifies filesystems into tier1, best-effort, manual-fuse, or excluded mounts.
 * @architecture Platform-layer mount probe in `src/bun/platform/` consumed by `distro.ts` and storage/cleaner domains.
 * @agent_note Duplicate bind mounts and virtual/network filesystems are excluded automatically to prevent double-counting or hangs.
 */

import { readFile } from "node:fs/promises";
import type {
	FilesystemType,
	MountClassification,
	MountInfoEntry,
} from "#shared/schemas/system.ts";

const EXCLUDED_EXACT_FS = new Set([
	"tmpfs",
	"devtmpfs",
	"proc",
	"sysfs",
	"devpts",
	"cgroup",
	"cgroup2",
	"pstore",
	"bpf",
	"tracefs",
	"securityfs",
	"debugfs",
	"configfs",
	"hugetlbfs",
	"mqueue",
	"ramfs",
	"overlay",
	"squashfs",
	"autofs",
	"efivarfs",
	"binfmt_misc",
	"rpc_pipefs",
	"nsfs",
]);

function unescapeMountField(value: string): string {
	return value
		.replaceAll("\\040", " ")
		.replaceAll("\\011", "\t")
		.replaceAll("\\012", "\n")
		.replaceAll("\\134", "\\");
}

function classifyFilesystem(
	fsType: string,
	source: string,
): {
	normalizedFs: FilesystemType;
	classification: MountClassification;
	excludeReason?: string;
} {
	const lower = fsType.toLowerCase();

	if (lower === "ext4" || lower === "ext3" || lower === "ext2") {
		return { normalizedFs: "ext4", classification: "tier1" };
	}
	if (lower === "btrfs") {
		return { normalizedFs: "btrfs", classification: "tier1" };
	}
	if (lower === "xfs") {
		return { normalizedFs: "xfs", classification: "best-effort" };
	}
	if (lower === "zfs") {
		return { normalizedFs: "zfs", classification: "best-effort" };
	}
	if (lower === "fuseblk") {
		return {
			normalizedFs: "fuseblk",
			classification: "manual-fuse",
			excludeReason:
				"Local block FUSE mount (manual scan only; skipped in auto-scans)",
		};
	}

	if (EXCLUDED_EXACT_FS.has(lower)) {
		return {
			normalizedFs: "other",
			classification: "excluded",
			excludeReason: `Virtual/system filesystem (${fsType})`,
		};
	}
	if (
		lower === "nfs" ||
		lower === "nfs4" ||
		lower === "cifs" ||
		lower === "smb3" ||
		lower === "smbfs" ||
		source.startsWith("//")
	) {
		return {
			normalizedFs: "other",
			classification: "excluded",
			excludeReason: `Network filesystem (${fsType})`,
		};
	}
	if (lower === "fuse" || lower.startsWith("fuse.")) {
		return {
			normalizedFs: "other",
			classification: "excluded",
			excludeReason: `FUSE filesystem (${fsType})`,
		};
	}

	return {
		normalizedFs: "other",
		classification: "excluded",
		excludeReason: `Unsupported filesystem (${fsType})`,
	};
}

function extractSubvolume(options: string): string | undefined {
	for (const opt of options.split(",")) {
		if (opt.startsWith("subvol=")) {
			return opt.slice("subvol=".length);
		}
	}
	return undefined;
}

/**
 * Parses Linux `/proc/self/mountinfo` and classifies mounts for safe storage scanning.
 */
export function parseMountInfo(raw: string): MountInfoEntry[] {
	const entries: MountInfoEntry[] = [];
	const seenBindKeys = new Set<string>();

	for (const line of raw.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;

		const sepIdx = trimmed.indexOf(" - ");
		if (sepIdx === -1) continue;

		const leftParts = trimmed.slice(0, sepIdx).split(" ");
		const rightParts = trimmed.slice(sepIdx + 3).split(" ");
		if (leftParts.length < 6 || rightParts.length < 3) continue;

		const rootInFs = unescapeMountField(leftParts[3] ?? "/");
		const mountPoint = unescapeMountField(leftParts[4] ?? "");
		const mountOptions = leftParts[5] ?? "";
		const fsType = rightParts[0] ?? "";
		const source = unescapeMountField(rightParts[1] ?? "");
		const superOptions = rightParts.slice(2).join(" ");

		if (!mountPoint || !fsType) continue;

		const isReadOnly = mountOptions.split(",").includes("ro");
		const { normalizedFs, classification, excludeReason } = classifyFilesystem(
			fsType,
			source,
		);
		const subvolume =
			normalizedFs === "btrfs" ? extractSubvolume(superOptions) : undefined;

		// Deduplicate bind mounts pointing to the same (source, rootInFs) unless it's a distinct Btrfs subvolume.
		const bindKey = `${source}::${rootInFs}::${subvolume ?? ""}`;
		if (
			classification !== "excluded" &&
			source.startsWith("/") &&
			seenBindKeys.has(bindKey)
		) {
			entries.push({
				mountPoint,
				source,
				fsType,
				normalizedFs,
				classification: "excluded",
				excludeReason: "Duplicate bind mount",
				isReadOnly,
				subvolume,
			});
			continue;
		}
		seenBindKeys.add(bindKey);

		entries.push({
			mountPoint,
			source,
			fsType,
			normalizedFs,
			classification,
			excludeReason,
			isReadOnly,
			subvolume,
		});
	}

	return entries;
}

export async function readSystemMounts(
	readMountInfo: () => Promise<string> = () =>
		readFile("/proc/self/mountinfo", "utf8"),
): Promise<{
	mounts: MountInfoEntry[];
	excludedMounts: MountInfoEntry[];
}> {
	try {
		const raw = await readMountInfo();
		const parsed = parseMountInfo(raw);
		return {
			mounts: parsed.filter(
				(m) =>
					m.classification === "tier1" || m.classification === "best-effort",
			),
			excludedMounts: parsed.filter(
				(m) =>
					m.classification === "excluded" || m.classification === "manual-fuse",
			),
		};
	} catch {
		return { mounts: [], excludedMounts: [] };
	}
}
