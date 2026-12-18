/**
 * @file test-shim.ts
 * @description Isolated `/tmp/prune-sandbox-*` test harness providing symlink-safe file operations and PATH-shimmed `CommandRunner`s.
 * @architecture Platform-layer test utility in `src/bun/platform/` used by unit tests to simulate CLI binaries and filesystem mutations safely.
 * @agent_note All paths are strictly confined to `/tmp/prune-sandbox-*` with sentinel verification; never bypass `verifySandboxRoot`.
 */

import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
/**
 * @file test-shim.ts
 * @description Isolated `/tmp/prune-sandbox-*` test harness providing symlink-safe file operations and PATH-shimmed `CommandRunner`s.
 * @architecture Platform-layer test utility in `src/bun/platform/` used by unit tests to simulate CLI binaries and filesystem mutations safely.
 * @agent_note All paths are strictly confined to `/tmp/prune-sandbox-*` with sentinel verification; never bypass `verifySandboxRoot`.
 */

import { dirname, isAbsolute, join, resolve } from "node:path";
/**
 * @file test-shim.ts
 * @description Isolated `/tmp/prune-sandbox-*` test harness providing symlink-safe file operations and PATH-shimmed `CommandRunner`s.
 * @architecture Platform-layer test utility in `src/bun/platform/` used by unit tests to simulate CLI binaries and filesystem mutations safely.
 * @agent_note All paths are strictly confined to `/tmp/prune-sandbox-*` with sentinel verification; never bypass `verifySandboxRoot`.
 */

import {
	BunCommandRunner,
	type CommandOptions,
	type CommandResult,
	type CommandRunner,
	type StreamLineHandler,
} from "./exec";

const TEST_SANDBOX_PREFIX = "/tmp/prune-sandbox-";
const TEST_SANDBOX_SENTINEL = ".prune-test-sandbox";
const TEST_SANDBOX_MARKER = "PRUNE_TEST_SANDBOX_V1";

const SAFE_PREFIX_RE = /^[a-zA-Z0-9_-]{1,24}$/;
const SAFE_BIN_RE = /^[a-zA-Z0-9._-]+$/;

/** Isolated temporary test workspace with shimmed binary execution. */
export interface TestSandbox {
	readonly root: string;
	readonly binDir: string;
	helperEnv(): Record<string, string>;
	resolve(relPath: string): string;
	mkdir(relPath: string): string;
	writeFile(relPath: string, content: string | Uint8Array): string;
	writeShim(name: string, scriptBody: string): string;
	createRunner(): CommandRunner;
	cleanup(): void;
}

/**
 * Verifies that `candidatePath` is a non-symlink directory under `/tmp/prune-sandbox-*`
 * containing a valid `.prune-test-sandbox` sentinel file.
 */
export function verifySandboxRoot(candidatePath: string): string {
	if (!candidatePath) {
		throw new Error("Sandbox path must be non-empty");
	}
	const lst = lstatSync(candidatePath);
	if (lst.isSymbolicLink() || !lst.isDirectory()) {
		throw new Error(
			`Invalid sandbox root (symlink or non-dir): ${candidatePath}`,
		);
	}
	const resolved = realpathSync(candidatePath);
	if (!resolved.startsWith(TEST_SANDBOX_PREFIX)) {
		throw new Error(`Sandbox root outside ${TEST_SANDBOX_PREFIX}: ${resolved}`);
	}
	const sentinel = join(resolved, TEST_SANDBOX_SENTINEL);
	const sentinelStat = lstatSync(sentinel);
	if (sentinelStat.isSymbolicLink() || !sentinelStat.isFile()) {
		throw new Error(`Invalid sandbox sentinel: ${sentinel}`);
	}
	const lines = readFileSync(sentinel, "utf8")
		.split("\n")
		.map((line) => line.trim());
	if (!lines.includes(TEST_SANDBOX_MARKER)) {
		throw new Error(`Missing ${TEST_SANDBOX_MARKER} marker in ${sentinel}`);
	}
	return resolved;
}

function resolveContainedPath(sandboxRoot: string, relPath: string): string {
	const verifiedRoot = verifySandboxRoot(sandboxRoot);
	if (!relPath || relPath.includes("\0") || isAbsolute(relPath)) {
		throw new Error(`Invalid relative sandbox path: ${relPath}`);
	}
	const segments = relPath
		.split("/")
		.filter((seg) => seg.length > 0 && seg !== ".");
	if (segments.some((seg) => seg === "..")) {
		throw new Error(`Path traversal rejected: ${relPath}`);
	}

	let cur = verifiedRoot;
	for (const seg of segments) {
		cur = join(cur, seg);
		try {
			const st = lstatSync(cur);
			if (st.isSymbolicLink()) {
				throw new Error(`Symlink escape rejected inside sandbox: ${cur}`);
			}
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
				throw err;
			}
		}
	}

	const finalPath = resolve(verifiedRoot, ...segments);
	if (finalPath !== verifiedRoot && !finalPath.startsWith(`${verifiedRoot}/`)) {
		throw new Error(`Resolved path escapes sandbox: ${finalPath}`);
	}
	return finalPath;
}

/**
 * Removes a verified `/tmp/prune-sandbox-*` directory tree.
 * Refuses any path lacking the `.prune-test-sandbox` sentinel or escaping `/tmp/prune-sandbox-*`.
 */
export function cleanupTestSandbox(sandboxPath: string): void {
	if (!existsSync(sandboxPath)) {
		return;
	}
	const verified = verifySandboxRoot(sandboxPath);
	rmSync(verified, { recursive: true, force: true });
}

/**
 * Creates an isolated `/tmp/prune-sandbox-<prefix>-*` directory with sentinel marker,
 * `bin/` PATH-shim directory, and containment-checked file/runner helpers.
 */
export function createTestSandbox(prefix = "test"): TestSandbox {
	if (!SAFE_PREFIX_RE.test(prefix)) {
		throw new Error(`Invalid sandbox prefix: ${prefix}`);
	}
	const raw = mkdtempSync(`${TEST_SANDBOX_PREFIX}${prefix}-`);
	chmodSync(raw, 0o700);
	writeFileSync(
		join(raw, TEST_SANDBOX_SENTINEL),
		`${TEST_SANDBOX_MARKER}\n`,
		"utf8",
	);
	const root = verifySandboxRoot(raw);
	const binDir = join(root, "bin");
	const homeDir = join(root, "home");
	mkdirSync(binDir, { recursive: true });
	mkdirSync(homeDir, { recursive: true });

	const resolvePath = (relPath: string): string =>
		resolveContainedPath(root, relPath);

	const mkdir = (relPath: string): string => {
		const target = resolvePath(relPath);
		mkdirSync(target, { recursive: true });
		return target;
	};

	const writeFile = (relPath: string, content: string | Uint8Array): string => {
		const target = resolvePath(relPath);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, content);
		return target;
	};

	const writeShim = (name: string, scriptBody: string): string => {
		if (!SAFE_BIN_RE.test(name)) {
			throw new Error(`Invalid shim binary name: ${name}`);
		}
		const target = resolvePath(`bin/${name}`);
		const fullScript = scriptBody.startsWith("#!")
			? scriptBody
			: `#!/bin/sh\n${scriptBody}`;
		writeFileSync(target, fullScript, "utf8");
		chmodSync(target, 0o755);
		return target;
	};

	const createRunner = (): CommandRunner => {
		const inner = new BunCommandRunner();
		const hasShimmed = (name: string): boolean =>
			SAFE_BIN_RE.test(name) && Bun.which(name, { PATH: binDir }) !== null;

		const buildEnv = (options?: CommandOptions): Record<string, string> => ({
			...options?.env,
			PATH: `${binDir}:/usr/bin:/bin`,
			HOME: homeDir,
			LC_ALL: "C.UTF-8",
		});

		const resolveShimmedArgv = (argv: string[]): string[] | null => {
			const cmd = argv[0];
			if (!cmd || !SAFE_BIN_RE.test(cmd)) return null;
			const resolvedBin = Bun.which(cmd, { PATH: binDir });
			if (!resolvedBin) return null;
			return [resolvedBin, ...argv.slice(1)];
		};

		return {
			hasBinary: hasShimmed,
			async run(
				argv: string[],
				options?: CommandOptions,
			): Promise<CommandResult> {
				const shimmed = resolveShimmedArgv(argv);
				if (!shimmed) {
					return {
						exitCode: 127,
						stdout: "",
						stderr: `Binary not shimmed in sandbox: ${argv[0] ?? ""}`,
					};
				}
				return inner.run(shimmed, { ...options, env: buildEnv(options) });
			},
			async stream(
				argv: string[],
				onLine: StreamLineHandler,
				options?: CommandOptions,
			): Promise<CommandResult> {
				const shimmed = resolveShimmedArgv(argv);
				if (!shimmed) {
					return {
						exitCode: 127,
						stdout: "",
						stderr: `Binary not shimmed in sandbox: ${argv[0] ?? ""}`,
					};
				}
				return inner.stream(shimmed, onLine, {
					...options,
					env: buildEnv(options),
				});
			},
		};
	};

	return {
		root,
		binDir,
		helperEnv: () => ({ PRUNE_HELPER_TEST_SANDBOX: root }),
		resolve: resolvePath,
		mkdir,
		writeFile,
		writeShim,
		createRunner,
		cleanup: () => cleanupTestSandbox(root),
	};
}
