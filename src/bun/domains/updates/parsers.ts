/**
 * @file parsers.ts
 * @description Parses package manager CLI output (`dnf`, `apt`, `pacman`, `flatpak`, `zypper`, `snap`) and computes canonical update digests.
 * @architecture Updates domain adapter consumed by `UpdatesService` to normalize heterogeneous package manager outputs into `UpdatePackageItem[]`.
 * @agent_note `computeUpdatesDigest` must stay byte-for-byte compatible with `_compute_canonical_digest` in `ops/helper/prune_helper_core.py`.
 */

import { createHash } from "node:crypto";
import type { UpdatePackageItem, UpdateTag } from "#shared/schemas/updates.ts";

const PKG_NAME_RE = /^[a-zA-Z0-9.+_:@-]+$/;

function inferTags(name: string, origin = "", summary = ""): UpdateTag[] {
	const tags = new Set<UpdateTag>();
	const lowerName = name.toLowerCase();
	const lowerOrig = `${origin} ${summary}`.toLowerCase();

	if (
		lowerOrig.includes("security") ||
		lowerOrig.includes("cve-") ||
		lowerOrig.includes("updates-security")
	) {
		tags.add("security");
	}
	if (
		lowerName === "kernel" ||
		lowerName.startsWith("kernel-") ||
		lowerName.startsWith("linux-image") ||
		lowerName === "linux" ||
		lowerName === "linux-lts" ||
		lowerName === "linux-zen"
	) {
		tags.add("kernel");
		tags.add("reboot-likely");
	}
	if (
		lowerName === "systemd" ||
		lowerName.startsWith("systemd-") ||
		lowerName === "glibc" ||
		lowerName === "dbus" ||
		lowerName.includes("nvidia") ||
		lowerName.includes("mesa") ||
		lowerName.includes("microcode")
	) {
		tags.add("reboot-likely");
	}
	return [...tags];
}

/**
 * Computes canonical SHA-256 digest matching ops/helper/prune_helper_core.py (`_compute_canonical_digest`).
 */
export function computeUpdatesDigest(items: UpdatePackageItem[]): string {
	const lines = items
		.map(
			(i) =>
				`${i.source}|${i.name}|${i.arch ?? ""}|${i.branch ?? ""}|${i.newVersion}`,
		)
		.sort();
	return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function parseDnfCheckUpgrade(stdout: string): UpdatePackageItem[] {
	const items: UpdatePackageItem[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith("Obsoleting Packages")) break;
		if (
			line.startsWith("Updating and loading") ||
			line.startsWith("Last metadata") ||
			line.startsWith("Security:")
		) {
			continue;
		}
		const parts = line.split(/\s+/);
		if (parts.length < 2 || !parts[0]?.includes(".")) continue;
		const nameArch = parts[0];
		const newVersion = parts[1] ?? "";
		const repo = parts[2] ?? "";
		const dot = nameArch.lastIndexOf(".");
		const name = nameArch.slice(0, dot);
		const arch = nameArch.slice(dot + 1);
		items.push({
			source: "dnf",
			name,
			arch,
			currentVersion: "installed",
			newVersion,
			tags: inferTags(name, repo),
		});
	}
	return items;
}

export function parseAptSimulatedUpgrade(stdout: string): UpdatePackageItem[] {
	const items: UpdatePackageItem[] = [];
	for (const line of stdout.split("\n")) {
		if (!line.startsWith("Inst ")) continue;
		const parts = line.split(/\s+/);
		const name = parts[1] ?? "";
		if (!name) continue;
		const oldMatch = line.match(/\[([^\]]+)\]/);
		const newMatch = line.match(/\(([^ )]+)\s*([^)]*)\)/);
		const currentVersion = oldMatch?.[1] ?? "installed";
		const newVersion = newMatch?.[1] ?? "";
		const origin = newMatch?.[2] ?? "";
		items.push({
			source: "apt",
			name,
			currentVersion,
			newVersion,
			tags: inferTags(name, origin),
		});
	}
	return items;
}

export function parsePacmanCheckUpdates(stdout: string): UpdatePackageItem[] {
	const items: UpdatePackageItem[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const parts = line.split(/\s+/);
		const name = parts[0] ?? "";
		if (!name || !PKG_NAME_RE.test(name)) continue;

		if (parts.length >= 4 && parts[2] === "->") {
			items.push({
				source: "pacman",
				name,
				currentVersion: parts[1] ?? "installed",
				newVersion: parts[3] ?? "",
				tags: inferTags(name),
			});
		} else {
			items.push({
				source: "pacman",
				name,
				currentVersion: parts[1] ?? "installed",
				newVersion: "",
				tags: inferTags(name),
			});
		}
	}
	return items;
}

export function parseFlatpakUpdates(stdout: string): UpdatePackageItem[] {
	const items: UpdatePackageItem[] = [];
	for (const raw of stdout.split("\n")) {
		const line = raw.trim();
		if (!line) continue;
		const parts = line.includes("\t") ? line.split("\t") : line.split(/\s+/);
		const ref = parts[0]?.trim() ?? "";
		const newVersion = parts[1]?.trim() ?? "";
		if (!ref) continue;
		const segs = ref.split("/");
		const name = segs[1] ?? ref;
		const arch = segs[2] ?? "";
		const branch = segs[3] ?? "";
		items.push({
			source: "flatpak",
			name,
			arch: arch || undefined,
			branch: branch || undefined,
			currentVersion: "installed",
			newVersion,
			tags: inferTags(name),
		});
	}
	return items;
}

export function parseZypperUpdates(stdout: string): UpdatePackageItem[] {
	const items: UpdatePackageItem[] = [];
	for (const raw of stdout.split("\n")) {
		if (!raw.includes("|")) continue;
		const cols = raw.split("|").map((c) => c.trim());
		// S | Repository | Name | Current Version | Available Version | Arch
		if (cols.length >= 6 && (cols[0] === "v" || cols[0] === "v+")) {
			const name = cols[2] ?? "";
			if (!name || name === "Name") continue;
			items.push({
				source: "zypper",
				name,
				currentVersion: cols[3] ?? "",
				newVersion: cols[4] ?? "",
				arch: cols[5] || undefined,
				tags: inferTags(name, cols[1] ?? ""),
			});
		}
	}
	return items;
}

export function parseSnapRefreshList(stdout: string): UpdatePackageItem[] {
	const items: UpdatePackageItem[] = [];
	for (const raw of stdout.split("\n").slice(1)) {
		const parts = raw.trim().split(/\s+/);
		if (parts.length < 2) continue;
		const name = parts[0] ?? "";
		if (!name || /All snaps up to date/i.test(raw)) continue;
		items.push({
			source: "snap",
			name,
			currentVersion: "installed",
			newVersion: parts[1] ?? "",
			tags: inferTags(name),
		});
	}
	return items;
}
