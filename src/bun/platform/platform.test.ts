/**
 * @file platform.test.ts
 * @description Unit tests for `src/bun/platform/` primitives including mount classification, capability probing, log redaction, and test sandboxes.
 * @architecture Tests `mounts.ts`, `distro.ts`, `probes.ts`, `logger.ts`, `exec.ts`, and `test-shim.ts` using mocked runners and sandboxes.
 * @agent_note Run via `bun run test`; never touch real `/usr/lib/prune` or system mounts in unit tests.
 */

import { describe, expect, test } from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
	HELPER_CORE_PATH,
	HELPER_FIRMWARE_PATH,
	HELPER_SESSION_PATH,
	POLKIT_POLICY_PATH,
	probeSystemCapabilities,
	verifyInstalledHelperFiles,
} from "./distro";
import {
	BunCommandRunner,
	type CommandOptions,
	type CommandResult,
	type CommandRunner,
	type StreamLineHandler,
} from "./exec";
import { EMBEDDED_HELPER_ASSETS } from "./helper-assets";
import { redactSensitiveText } from "./logger";
import { parseMountInfo, readSystemMounts } from "./mounts";
import {
	parseHumanByteSize,
	probeJournalDiskUsage,
	probeOrphanPackages,
	probePowerSupply,
} from "./probes";
import {
	cleanupTestSandbox,
	createTestSandbox,
	verifySandboxRoot,
} from "./test-shim";

function createMockRunner(binaries: string[]): CommandRunner {
	const set = new Set(binaries);
	return {
		hasBinary: (name: string) => set.has(name),
		async run(
			_argv: string[],
			_options?: CommandOptions,
		): Promise<CommandResult> {
			return { exitCode: 1, stdout: "", stderr: "" };
		},
		async stream(
			_argv: string[],
			_onLine: StreamLineHandler,
			_options?: CommandOptions,
		): Promise<CommandResult> {
			return { exitCode: 1, stdout: "", stderr: "" };
		},
	};
}

describe("parseMountInfo", () => {
	test("classifies tier1, best-effort, manual-fuse, excluded, and bind-loop mounts", () => {
		const fixture = [
			"28 1 259:2 /@ / rw,relatime shared:1 - btrfs /dev/nvme0n1p2 rw,compress=zstd:1,subvol=/@",
			"29 28 259:2 /@home /home rw,relatime shared:2 - btrfs /dev/nvme0n1p2 rw,compress=zstd:1,subvol=/@home",
			"30 28 8:1 / /mnt/data rw,relatime - ext4 /dev/sda1 rw",
			"31 28 8:2 / /mnt/win rw,relatime - fuseblk /dev/sdb1 rw,allow_other",
			"32 28 0:25 / /tmp rw,nosuid,nodev - tmpfs tmpfs rw",
			"33 28 0:42 / /mnt/nas ro,relatime - nfs4 192.168.1.5:/share ro",
			"34 28 0:55 / /home/user/remote rw,nosuid - fuse.sshfs user@host:/home rw",
			"35 28 8:1 / /mnt/data-bind rw,relatime - ext4 /dev/sda1 rw",
		].join("\n");

		const parsed = parseMountInfo(fixture);
		const byMount = new Map(parsed.map((m) => [m.mountPoint, m]));

		expect(byMount.get("/")?.classification).toBe("tier1");
		expect(byMount.get("/")?.subvolume).toBe("/@");
		expect(byMount.get("/home")?.classification).toBe("tier1");
		expect(byMount.get("/home")?.subvolume).toBe("/@home");
		expect(byMount.get("/mnt/data")?.classification).toBe("tier1");
		expect(byMount.get("/mnt/win")?.classification).toBe("manual-fuse");
		expect(byMount.get("/mnt/win")?.normalizedFs).toBe("fuseblk");
		expect(byMount.get("/tmp")?.classification).toBe("excluded");
		expect(byMount.get("/mnt/nas")?.classification).toBe("excluded");
		expect(byMount.get("/home/user/remote")?.classification).toBe("excluded");
		expect(byMount.get("/mnt/data-bind")?.classification).toBe("excluded");
		expect(byMount.get("/mnt/data-bind")?.excludeReason).toBe(
			"Duplicate bind mount",
		);
	});

	test("keeps manual-fuse out of auto-scan mounts and surfaces it in excludedMounts", async () => {
		const fixture = [
			"28 1 259:2 /@ / rw,relatime - btrfs /dev/nvme0n1p2 rw,subvol=/@",
			"31 28 8:2 / /mnt/win rw,relatime - fuseblk /dev/sdb1 rw,allow_other",
		].join("\n");
		const res = await readSystemMounts(async () => fixture);
		expect(res.mounts.map((m) => m.mountPoint)).toEqual(["/"]);
		expect(res.excludedMounts.map((m) => m.mountPoint)).toEqual(["/mnt/win"]);
		expect(res.excludedMounts[0]?.classification).toBe("manual-fuse");
	});
});

describe("probeSystemCapabilities", () => {
	test("detects Fedora, snapshot tools, immutable markers, and mounts", async () => {
		const runner = createMockRunner([
			"dnf5",
			"flatpak",
			"snapper",
			"pkexec",
			"fwupdmgr",
			"journalctl",
		]);

		const caps = await probeSystemCapabilities(runner, {
			readOsRelease: async () =>
				'ID=fedora\nPRETTY_NAME="Fedora Linux 44 (Workstation Edition)"\n',
			readMountInfo: async () =>
				"28 1 259:2 /@ / rw,relatime - btrfs /dev/nvme0n1p2 rw,subvol=/@\n",
			pathExists: async (p) =>
				p === "/run/systemd/system" ||
				p === "/run/ostree-booted" ||
				p === "/etc/snapper/configs/root",
			checkHelperInstalled: async () => ({
				installed: true,
				path: HELPER_SESSION_PATH,
			}),
			checkPolkitAgent: async () => true,
		});

		expect(caps.distroFamily).toBe("fedora");
		expect(caps.packageManagers).toEqual(["dnf", "flatpak"]);
		expect(caps.snapshotTools).toEqual(["snapper"]);
		expect(caps.isImmutableOs).toBe(true);
		expect(caps.hasSystemd).toBe(true);
		expect(caps.hasPolkitAgent).toBe(true);
		expect(caps.hasHelperInstalled).toBe(true);
		expect(caps.mounts.length).toBe(1);
	});

	test("does not false-positive immutable OS on rpm-ostree binary presence or unconfigured snapper", async () => {
		const runner = createMockRunner([
			"dnf5",
			"rpm-ostree",
			"snapper",
			"pkexec",
		]);
		const caps = await probeSystemCapabilities(runner, {
			readOsRelease: async () => 'ID=fedora\nPRETTY_NAME="Fedora 44"\n',
			readMountInfo: async () =>
				"28 1 259:2 /@ / rw,relatime - btrfs /dev/nvme0n1p2 rw,subvol=/@\n",
			pathExists: async (p) => p === "/run/systemd/system",
			checkPolkitAgent: async () => false,
		});

		expect(caps.isImmutableOs).toBe(false);
		expect(caps.snapshotTools).toEqual([]);
	});

	test("enforces strict root:root non-writable modes across all 4 helper/policy files", async () => {
		const validStats = new Map<
			string,
			{ isFile: boolean; uid: number; gid: number; mode: number }
		>([
			[POLKIT_POLICY_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100644 }],
			[HELPER_CORE_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100644 }],
			[HELPER_SESSION_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100755 }],
			[HELPER_FIRMWARE_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100755 }],
		]);

		const ok = await verifyInstalledHelperFiles(
			async (p) => validStats.get(p) ?? null,
		);
		expect(ok.installed).toBe(true);
		expect(ok.path).toBe(HELPER_SESSION_PATH);

		const weakStats = new Map(validStats);
		weakStats.set(HELPER_SESSION_PATH, {
			isFile: true,
			uid: 0,
			gid: 0,
			mode: 0o100777,
		});
		const badMode = await verifyInstalledHelperFiles(
			async (p) => weakStats.get(p) ?? null,
		);
		expect(badMode.installed).toBe(false);

		const missingFirmware = new Map(validStats);
		missingFirmware.delete(HELPER_FIRMWARE_PATH);
		const missing = await verifyInstalledHelperFiles(
			async (p) => missingFirmware.get(p) ?? null,
		);
		expect(missing.installed).toBe(false);
	});

	test("detects helper SHA-256 drift against embedded assets cleanly", async () => {
		const validStats = new Map<
			string,
			{ isFile: boolean; uid: number; gid: number; mode: number }
		>([
			[POLKIT_POLICY_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100644 }],
			[HELPER_CORE_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100644 }],
			[HELPER_SESSION_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100755 }],
			[HELPER_FIRMWARE_PATH, { isFile: true, uid: 0, gid: 0, mode: 0o100755 }],
		]);
		const matchingMap = new Map(
			EMBEDDED_HELPER_ASSETS.map((a) => [a.targetPath, a.content]),
		);

		const upToDateRes = await verifyInstalledHelperFiles(
			async (p) => validStats.get(p) ?? null,
			async (p) => matchingMap.get(p) ?? null,
		);
		expect(upToDateRes.installed).toBe(true);
		expect(upToDateRes.upToDate).toBe(true);
		expect(upToDateRes.outdatedFiles).toEqual([]);

		const driftedMap = new Map(matchingMap);
		driftedMap.set(HELPER_CORE_PATH, "# outdated helper core\n");
		const driftedRes = await verifyInstalledHelperFiles(
			async (p) => validStats.get(p) ?? null,
			async (p) => driftedMap.get(p) ?? null,
		);
		expect(driftedRes.installed).toBe(true);
		expect(driftedRes.upToDate).toBe(false);
		expect(driftedRes.outdatedFiles).toEqual([HELPER_CORE_PATH]);
	});
});

describe("BunCommandRunner", () => {
	test("streams stdout lines and cancels process group within 2s", async () => {
		const runner = new BunCommandRunner();
		const lines: string[] = [];
		const controller = new AbortController();

		const start = Date.now();
		setTimeout(() => controller.abort(), 120);

		const res = await runner.stream(
			[
				"python3",
				"-u",
				"-c",
				'import time; print("hello", flush=True); time.sleep(10)',
			],
			(_stream, line) => lines.push(line),
			{ signal: controller.signal, gracePeriodMs: 250 },
		);

		const elapsedMs = Date.now() - start;
		expect(lines).toContain("hello");
		expect(res.cancelled).toBe(true);
		expect(elapsedMs).toBeLessThan(2000);
	});

	test("launchDetached handles empty argv, missing binary, fast failure, and detached settleMs timeout", async () => {
		const runner = new BunCommandRunner();

		const emptyRes = await runner.launchDetached([]);
		expect(emptyRes.exitCode).toBe(2);

		const missingRes = await runner.launchDetached([
			"prune-nonexistent-binary-12345",
		]);
		expect(missingRes.exitCode).toBe(127);

		const failRes = await runner.launchDetached([
			process.execPath,
			"-e",
			"console.error('boom'); process.exit(3);",
		]);
		expect(failRes.exitCode).toBe(3);
		expect(failRes.stderr).toContain("boom");

		const start = Date.now();
		const detachedRes = await runner.launchDetached(
			[process.execPath, "-e", "setTimeout(() => {}, 800);"],
			{ settleMs: 80 },
		);
		const elapsedMs = Date.now() - start;
		expect(detachedRes).toEqual({ exitCode: 0, stdout: "", stderr: "" });
		expect(elapsedMs).toBeLessThan(400);
	});
});

describe("redactSensitiveText", () => {
	test("redacts Bearer tokens, passwords, and URL credentials", () => {
		const raw =
			"Authorization: Bearer abc.def.ghi token=mysecret https://alice:hunter2@example.com/repo";
		const clean = redactSensitiveText(raw);
		expect(clean).not.toContain("abc.def.ghi");
		expect(clean).not.toContain("mysecret");
		expect(clean).not.toContain("hunter2");
		expect(clean).toContain("[REDACTED]");
	});
});

function withPowerSandbox(
	fn: (powerDir: string) => void,
	entries: Record<string, Record<string, string>>,
): void {
	const sandbox = mkdtempSync("/tmp/prune-sandbox-");
	try {
		writeFileSync(
			join(sandbox, ".prune-test-sandbox"),
			"PRUNE_TEST_SANDBOX_V1\n",
		);
		const powerDir = join(sandbox, "sys/class/power_supply");
		mkdirSync(powerDir, { recursive: true });
		for (const [name, files] of Object.entries(entries)) {
			const dir = join(powerDir, name);
			mkdirSync(dir, { recursive: true });
			for (const [fileName, content] of Object.entries(files)) {
				writeFileSync(join(dir, fileName), content);
			}
		}
		fn(powerDir);
	} finally {
		if (sandbox.startsWith("/tmp/prune-sandbox-")) {
			rmSync(sandbox, { recursive: true, force: true });
		}
	}
}

describe("probePowerSupply", () => {
	test("treats missing directory and battery-less desktops as AC online", () => {
		expect(probePowerSupply("/tmp/prune-sandbox-does-not-exist")).toEqual({
			hasBattery: false,
			acOnline: true,
			anyCharging: false,
			lowestDischargingPct: null,
			batteryLow: false,
		});

		withPowerSandbox(
			(powerDir) => {
				expect(probePowerSupply(powerDir)).toEqual({
					hasBattery: false,
					acOnline: true,
					anyCharging: false,
					lowestDischargingPct: null,
					batteryLow: false,
				});
			},
			{ ADP1: { type: "Mains\n", online: "0\n" } },
		);
	});

	test("recognizes USB* power supplies with online=1 as AC online", () => {
		withPowerSandbox(
			(powerDir) => {
				expect(probePowerSupply(powerDir)).toEqual({
					hasBattery: true,
					acOnline: true,
					anyCharging: false,
					lowestDischargingPct: 15,
					batteryLow: false,
				});
			},
			{
				ucsi_source_psy: { type: "USB_PD\n", online: "1\n" },
				BAT0: { type: "Battery\n", status: "Discharging\n", capacity: "15\n" },
			},
		);
	});

	test("treats Charging/Full/Not charging as AC online when no battery is discharging", () => {
		for (const status of ["Charging", "Full", "Not charging"]) {
			withPowerSandbox(
				(powerDir) => {
					expect(probePowerSupply(powerDir)).toEqual({
						hasBattery: true,
						acOnline: true,
						anyCharging: true,
						lowestDischargingPct: null,
						batteryLow: false,
					});
				},
				{
					AC: { type: "Mains\n", online: "0\n" },
					BAT0: { type: "Battery\n", status: `${status}\n`, capacity: "20\n" },
				},
			);
		}
	});

	test("reports batteryLow on dual-battery system with discharging battery below 30%", () => {
		withPowerSandbox(
			(powerDir) => {
				expect(probePowerSupply(powerDir)).toEqual({
					hasBattery: true,
					acOnline: false,
					anyCharging: true,
					lowestDischargingPct: 25,
					batteryLow: true,
				});
			},
			{
				AC: { type: "Mains\n", online: "0\n" },
				BAT0: { type: "Battery\n", status: "Charging\n", capacity: "90\n" },
				BAT1: { type: "Battery\n", status: "Discharging\n", capacity: "25\n" },
			},
		);
	});

	test("never treats empty capacity string as 0 and enforces strict <30 threshold", () => {
		withPowerSandbox(
			(powerDir) => {
				expect(probePowerSupply(powerDir)).toEqual({
					hasBattery: true,
					acOnline: false,
					anyCharging: false,
					lowestDischargingPct: null,
					batteryLow: false,
				});
			},
			{
				AC: { type: "Mains\n", online: "0\n" },
				BAT0: { type: "Battery\n", status: "Discharging\n", capacity: "" },
				BAT1: { type: "Battery\n", status: "Discharging\n", capacity: "abc\n" },
			},
		);

		withPowerSandbox(
			(powerDir) => {
				expect(probePowerSupply(powerDir)).toEqual({
					hasBattery: true,
					acOnline: false,
					anyCharging: false,
					lowestDischargingPct: 30,
					batteryLow: false,
				});
			},
			{
				BAT0: { type: "Battery\n", status: "Discharging\n", capacity: "30\n" },
			},
		);

		withPowerSandbox(
			(powerDir) => {
				expect(probePowerSupply(powerDir)).toEqual({
					hasBattery: true,
					acOnline: false,
					anyCharging: false,
					lowestDischargingPct: 0,
					batteryLow: true,
				});
			},
			{
				BAT0: { type: "Battery\n", status: "Discharging\n", capacity: "0\n" },
			},
		);
	});
});

describe("parseHumanByteSize", () => {
	test("parses B, K/KB/KiB, M/MB/MiB, G/GB/GiB, T/TB/TiB, P/PB/PiB and rejects invalid inputs", () => {
		expect(parseHumanByteSize("512 B")).toBe(512);
		expect(parseHumanByteSize("2 K")).toBe(2 * 1024);
		expect(parseHumanByteSize("2 KB")).toBe(2 * 1000);
		expect(parseHumanByteSize("2 KiB")).toBe(2 * 1024);
		expect(parseHumanByteSize("1.5M")).toBe(Math.round(1.5 * 1024 ** 2));
		expect(parseHumanByteSize("3 MB")).toBe(3 * 1000 ** 2);
		expect(parseHumanByteSize("3 MiB")).toBe(3 * 1024 ** 2);
		expect(
			parseHumanByteSize(
				"Archived and active journals take up 1.5G in the file system.",
			),
		).toBe(Math.round(1.5 * 1024 ** 3));
		expect(parseHumanByteSize("2 GB")).toBe(2 * 1000 ** 3);
		expect(parseHumanByteSize("2 GiB")).toBe(2 * 1024 ** 3);
		expect(parseHumanByteSize("1 T")).toBe(1024 ** 4);
		expect(parseHumanByteSize("2 TB")).toBe(2 * 1000 ** 4);
		expect(parseHumanByteSize("1 TiB")).toBe(1024 ** 4);
		expect(parseHumanByteSize("1 P")).toBe(1024 ** 5);
		expect(parseHumanByteSize("2 PB")).toBe(2 * 1000 ** 5);
		expect(parseHumanByteSize("1 PiB")).toBe(1024 ** 5);
		expect(parseHumanByteSize("")).toBe(0);
		expect(parseHumanByteSize("No journals found")).toBe(0);
	});
});

describe("probeJournalDiskUsage", () => {
	test("skips execution when hasJournalctl is false and checks exitCode === 0", async () => {
		const calls: string[][] = [];
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				calls.push(argv);
				return {
					exitCode: 0,
					stdout:
						"Archived and active journals take up 256.0M in the file system.\n",
					stderr: "",
				};
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		expect(await probeJournalDiskUsage(runner, false)).toBe(0);
		expect(calls).toEqual([]);

		expect(await probeJournalDiskUsage(runner, true)).toBe(256 * 1024 ** 2);
		expect(calls).toEqual([["journalctl", "--disk-usage"]]);

		const failingRunner: CommandRunner = {
			...runner,
			async run() {
				return { exitCode: 1, stdout: "999G", stderr: "denied" };
			},
		};
		expect(await probeJournalDiskUsage(failingRunner, true)).toBe(0);
	});
});

describe("probeOrphanPackages", () => {
	test("returns [] for immutable OS or undefined package manager without running commands", async () => {
		const calls: string[][] = [];
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				calls.push(argv);
				return { exitCode: 0, stdout: "foo\n", stderr: "" };
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		expect(await probeOrphanPackages(runner, undefined)).toEqual([]);
		expect(
			await probeOrphanPackages(runner, "pacman", { isImmutableOs: true }),
		).toEqual([]);
		expect(calls).toEqual([]);
	});

	test("parses pacman -Qdtq for exitCode 0 and returns [] on exitCode 1", async () => {
		let exitCode = 0;
		const calls: string[][] = [];
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				calls.push(argv);
				return {
					exitCode,
					stdout: exitCode === 0 ? "zlib-ng\nfoo\nzlib-ng\n\nbar\n" : "",
					stderr: "",
				};
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		expect(await probeOrphanPackages(runner, "pacman")).toEqual([
			"bar",
			"foo",
			"zlib-ng",
		]);
		expect(calls).toEqual([["pacman", "-Qdtq"]]);

		exitCode = 1;
		expect(await probeOrphanPackages(runner, "pacman")).toEqual([]);
	});

	test("parses apt-get -s autoremove Remv lines on exitCode 0", async () => {
		const calls: string[][] = [];
		const runner: CommandRunner = {
			hasBinary: () => true,
			async run(argv) {
				calls.push(argv);
				return {
					exitCode: 0,
					stdout: [
						"Reading package lists...",
						"Remv libfoo:amd64 [1.0-1]",
						"Remv bar [2.1]",
						"Remv libfoo:amd64 [1.0-1]",
					].join("\n"),
					stderr: "",
				};
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		expect(await probeOrphanPackages(runner, "apt")).toEqual([
			"bar",
			"libfoo:amd64",
		]);
		expect(calls).toEqual([["apt-get", "-s", "autoremove"]]);
	});

	test("parses dnf/dnf5 autoremove --assumeno Removing blocks for exitCode 0 and 1", async () => {
		const calls: string[][] = [];
		const runner: CommandRunner = {
			hasBinary: (name) => name === "dnf5",
			async run(argv) {
				calls.push(argv);
				return {
					exitCode: 1,
					stdout: [
						"Package                Arch   Version       Repository Size",
						"Removing:",
						" libunused             x86_64 1.2-3.fc44    @fedora    1.2 MiB",
						"Removing unused dependencies:",
						" ==ignore-eq           x86_64 1.0           @fedora    100 B",
						" singlewordonly",
						" bad;pkg               x86_64 1.0           @fedora    100 B",
						" dep-alpha.core        noarch 0.9-1.fc44    @updates   450 KiB",
						"",
						"Transaction Summary",
						"Remove  2 Packages",
					].join("\n"),
					stderr: "",
				};
			},
			async stream() {
				return { exitCode: 1, stdout: "", stderr: "" };
			},
		};

		expect(await probeOrphanPackages(runner, "dnf")).toEqual([
			"dep-alpha.core",
			"libunused",
		]);
		expect(calls).toEqual([["dnf5", "autoremove", "--assumeno"]]);
	});
});

describe("test-shim sandbox helper", () => {
	test("creates verified /tmp/prune-sandbox-* tree, runs shimmed binaries only, and enforces sentinel/realpath on cleanup", async () => {
		const sandbox = createTestSandbox("shimcheck");
		const outsideDir = mkdtempSync("/tmp/prune-outside-");
		const escapeLink = join(sandbox.root, "escape-link");
		try {
			expect(sandbox.root.startsWith("/tmp/prune-sandbox-shimcheck-")).toBe(
				true,
			);
			expect(verifySandboxRoot(sandbox.root)).toBe(sandbox.root);
			expect(
				readFileSync(join(sandbox.root, ".prune-test-sandbox"), "utf8").trim(),
			).toBe("PRUNE_TEST_SANDBOX_V1");

			sandbox.writeShim("demo-tool", 'echo "ok:$1"\n');
			const runner = sandbox.createRunner();
			expect(runner.hasBinary("demo-tool")).toBe(true);
			expect(runner.hasBinary("ls")).toBe(false);

			const okRes = await runner.run(["demo-tool", "hello"]);
			expect(okRes.exitCode).toBe(0);
			expect(okRes.stdout.trim()).toBe("ok:hello");

			const blockedRes = await runner.run(["ls"]);
			expect(blockedRes.exitCode).toBe(127);

			// Containment rejects symlink escapes and traversal
			symlinkSync(outsideDir, escapeLink);
			expect(() => sandbox.resolve("escape-link/evil.txt")).toThrow();
			expect(() => sandbox.resolve("../outside")).toThrow();

			// Cleanup refuses paths outside /tmp/prune-sandbox-* or missing sentinel
			expect(() => cleanupTestSandbox(outsideDir)).toThrow();
			expect(() => verifySandboxRoot(outsideDir)).toThrow();
		} finally {
			rmSync(outsideDir, { recursive: true, force: true });
			sandbox.cleanup();
			expect(existsSync(sandbox.root)).toBe(false);
		}
	});
});
