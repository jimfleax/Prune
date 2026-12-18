/**
 * @file helper-assets.ts
 * @description Embeds privileged Python helper scripts and Polkit policy XML with SHA-256 digests for runtime verification and installation.
 * @architecture Platform-layer asset bundle in `src/bun/platform/` consumed by `distro.ts` and `privilege-session.ts`.
 * @agent_note Imports raw text files from `ops/helper/` and `ops/polkit/` via Bun text imports; keep paths aligned with `ops/` layout.
 */

import { createHash } from "node:crypto";
import type { HelperAssetDigest } from "#shared/schemas/system.ts";
import helperCoreSource from "../../../ops/helper/prune_helper_core.py" with {
	type: "text",
};
import helperInstallerPy from "../../../ops/helper/prune_helper_installer.py" with {
	type: "text",
};
import helperFirmwareEntry from "../../../ops/helper/prune-helper-firmware" with {
	type: "text",
};
import helperSessionEntry from "../../../ops/helper/prune-helper-session" with {
	type: "text",
};
import polkitPolicyXml from "../../../ops/polkit/dev.prune.linux.policy" with {
	type: "text",
};

export const HELPER_SESSION_PATH = "/usr/lib/prune/prune-helper-session";
export const HELPER_FIRMWARE_PATH = "/usr/lib/prune/prune-helper-firmware";
export const HELPER_CORE_PATH = "/usr/lib/prune/prune_helper_core.py";
export const POLKIT_POLICY_PATH =
	"/usr/share/polkit-1/actions/dev.prune.linux.policy";

export const HELPER_INSTALLER_ARGV = [
	"pkexec",
	"/usr/bin/python3",
	"-I",
	"-",
] as const;

/** Embedded privileged helper or Polkit asset with expected permissions and SHA-256 digest. */
export interface EmbeddedHelperAsset {
	targetPath: string;
	mode: number;
	requireExecutable: boolean;
	content: string;
	sha256: string;
}

function sha256Hex(content: string): string {
	return createHash("sha256").update(content, "utf8").digest("hex");
}

export const EMBEDDED_HELPER_ASSETS: readonly EmbeddedHelperAsset[] = [
	{
		targetPath: POLKIT_POLICY_PATH,
		mode: 0o644,
		requireExecutable: false,
		content: polkitPolicyXml,
		sha256: sha256Hex(polkitPolicyXml),
	},
	{
		targetPath: HELPER_CORE_PATH,
		mode: 0o644,
		requireExecutable: false,
		content: helperCoreSource,
		sha256: sha256Hex(helperCoreSource),
	},
	{
		targetPath: HELPER_SESSION_PATH,
		mode: 0o755,
		requireExecutable: true,
		content: helperSessionEntry,
		sha256: sha256Hex(helperSessionEntry),
	},
	{
		targetPath: HELPER_FIRMWARE_PATH,
		mode: 0o755,
		requireExecutable: true,
		content: helperFirmwareEntry,
		sha256: sha256Hex(helperFirmwareEntry),
	},
];

/**
 * Returns SHA-256 digests and target modes for all embedded helper assets.
 * @returns Array of `HelperAssetDigest` descriptors for UI/RPC inspection.
 */
export function getHelperInstallDigests(): HelperAssetDigest[] {
	return EMBEDDED_HELPER_ASSETS.map((asset) => ({
		targetPath: asset.targetPath,
		mode: asset.mode,
		sha256: asset.sha256,
	}));
}

/**
 * Builds a self-contained Python installer script for `pkexec` stdin execution.
 * @returns Python source string embedding base64-encoded helper assets and SHA-256 verification.
 */
export function buildPrivilegedInstallerStdinScript(): string {
	const manifest = EMBEDDED_HELPER_ASSETS.map((asset) => ({
		targetPath: asset.targetPath,
		sha256: asset.sha256,
		contentBase64: Buffer.from(asset.content, "utf8").toString("base64"),
	}));
	const manifestJson = JSON.stringify(manifest);
	return `${helperInstallerPy}\n\nif __name__ == "__main__":\n    raise SystemExit(run_embedded_installer(${JSON.stringify(manifestJson)}))\n`;
}
