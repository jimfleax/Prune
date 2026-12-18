/**
 * @file exec.ts
 * @description Safe argv-only `CommandRunner` abstraction and Bun subprocess implementation with process-group cancellation and line streaming.
 * @architecture Core platform primitive in `src/bun/platform/` used by all backend domains and engine components to execute OS commands.
 * @agent_note Never pass shell strings (`sh -c`); always pass explicit `string[]` argv arrays and honor `AbortSignal` for clean SIGTERM/SIGKILL teardown.
 */

import { AppError } from "#shared/errors.ts";

/** Result returned by `CommandRunner.run` or `CommandRunner.stream`. */
export interface CommandResult {
	exitCode: number;
	stdout: string;
	stderr: string;
	cancelled?: boolean;
	timedOut?: boolean;
}

/**
 * Throws `AppError("Cancelled", message)` when `signal?.aborted` or `cancelled` is truthy.
 */
export function throwIfAborted(
	signal?: AbortSignal,
	cancelled?: boolean,
	message = "Operation cancelled",
): void {
	if (signal?.aborted || cancelled) {
		throw new AppError("Cancelled", message);
	}
}

export interface CommandOptions {
	timeoutMs?: number;
	env?: Record<string, string>;
	signal?: AbortSignal;
	gracePeriodMs?: number;
}

export interface DetachedCommandOptions {
	settleMs?: number;
	env?: Record<string, string>;
}

export type StreamLineHandler = (
	stream: "stdout" | "stderr",
	line: string,
) => void;

/** Abstraction for executing OS commands via explicit argv arrays without shell interpolation. */
export interface CommandRunner {
	run(argv: string[], options?: CommandOptions): Promise<CommandResult>;
	stream(
		argv: string[],
		onLine: StreamLineHandler,
		options?: CommandOptions,
	): Promise<CommandResult>;
	launchDetached?(
		argv: string[],
		options?: DetachedCommandOptions,
	): Promise<CommandResult>;
	hasBinary(name: string): boolean;
}

const DEFAULT_GRACE_MS = 1500;
const MAX_LINE_LENGTH = 8192;

function killProcessGroup(pid: number, sig: "SIGTERM" | "SIGKILL"): boolean {
	try {
		process.kill(-pid, sig);
		return true;
	} catch {
		return false;
	}
}

async function readStreamLines(
	readable: ReadableStream<Uint8Array> | null,
	streamName: "stdout" | "stderr",
	onLine?: StreamLineHandler,
): Promise<string> {
	if (!readable) return "";
	const reader = readable.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	const chunks: string[] = [];

	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			const text = decoder.decode(value, { stream: true });
			chunks.push(text);
			if (onLine) {
				buffer += text;
				let newlineIdx = buffer.indexOf("\n");
				while (newlineIdx !== -1) {
					const rawLine = buffer.slice(0, newlineIdx).replace(/\r$/, "");
					const bounded =
						rawLine.length > MAX_LINE_LENGTH
							? `${rawLine.slice(0, MAX_LINE_LENGTH)}…`
							: rawLine;
					onLine(streamName, bounded);
					buffer = buffer.slice(newlineIdx + 1);
					newlineIdx = buffer.indexOf("\n");
				}
			}
		}
		const tail = decoder.decode();
		if (tail) {
			chunks.push(tail);
			if (onLine) buffer += tail;
		}
		if (onLine && buffer.length > 0) {
			const bounded =
				buffer.length > MAX_LINE_LENGTH
					? `${buffer.slice(0, MAX_LINE_LENGTH)}…`
					: buffer;
			onLine(streamName, bounded);
		}
	} catch {
		// Stream may close abruptly during SIGTERM/SIGKILL cancellation.
	} finally {
		reader.releaseLock();
	}

	return chunks.join("");
}

/**
 * Executes external Linux commands safely via explicit argv arrays without a shell.
 * Supports AbortSignal cancellation and detached process-group SIGTERM -> SIGKILL escalation.
 */
export class BunCommandRunner implements CommandRunner {
	private readonly setsidPath: string | null;

	constructor() {
		this.setsidPath = Bun.which("setsid");
	}

	hasBinary(name: string): boolean {
		return Bun.which(name) !== null;
	}

	async run(
		argv: string[],
		options: CommandOptions = {},
	): Promise<CommandResult> {
		return this.execInternal(argv, undefined, options);
	}

	async stream(
		argv: string[],
		onLine: StreamLineHandler,
		options: CommandOptions = {},
	): Promise<CommandResult> {
		return this.execInternal(argv, onLine, options);
	}

	/** Launches a detached GUI/background command without blocking on long-lived children. */
	async launchDetached(
		argv: string[],
		options: DetachedCommandOptions = {},
	): Promise<CommandResult> {
		const [cmd, ...rest] = argv;
		if (!cmd) {
			return { exitCode: 2, stdout: "", stderr: "Empty command argv" };
		}

		let proc: ReturnType<typeof Bun.spawn>;
		try {
			proc = Bun.spawn([cmd, ...rest], {
				detached: true,
				stdin: "ignore",
				stdout: "ignore",
				stderr: "pipe",
				env: options.env ? { ...process.env, ...options.env } : process.env,
			});
		} catch (error) {
			return {
				exitCode: 127,
				stdout: "",
				stderr: error instanceof Error ? error.message : String(error),
			};
		}

		const settleMs = options.settleMs ?? 400;
		const reader =
			proc.stderr && typeof proc.stderr !== "number"
				? proc.stderr.getReader()
				: null;

		const readStderr = async (): Promise<string> => {
			if (!reader) return "";
			const decoder = new TextDecoder();
			const chunks: string[] = [];
			try {
				while (true) {
					const { value, done } = await reader.read();
					if (done) break;
					chunks.push(decoder.decode(value, { stream: true }));
				}
				const tail = decoder.decode();
				if (tail) chunks.push(tail);
			} catch {
				// Stream may close or cancel when detached process settles.
			} finally {
				reader.releaseLock();
			}
			return chunks.join("");
		};

		const stderrPromise = readStderr();
		let settledByTimer = false;
		let settleTimer: ReturnType<typeof setTimeout> | undefined;

		const outcome = await Promise.race([
			proc.exited.then((exitCode) => ({ kind: "exited" as const, exitCode })),
			new Promise<{ kind: "settled" }>((resolve) => {
				settleTimer = setTimeout(() => {
					settledByTimer = true;
					void reader?.cancel().catch(() => {});
					proc.unref();
					resolve({ kind: "settled" });
				}, settleMs);
				settleTimer.unref?.();
			}),
		]);

		if (settleTimer) {
			clearTimeout(settleTimer);
		}

		if (outcome.kind === "settled" || settledByTimer) {
			await stderrPromise;
			return { exitCode: 0, stdout: "", stderr: "" };
		}

		const stderr = await stderrPromise;
		return {
			exitCode: outcome.exitCode,
			stdout: "",
			stderr,
		};
	}

	private async execInternal(
		argv: string[],
		onLine: StreamLineHandler | undefined,
		options: CommandOptions,
	): Promise<CommandResult> {
		const [cmd, ...rest] = argv;
		if (!cmd) {
			return { exitCode: 2, stdout: "", stderr: "Empty command argv" };
		}

		if (options.signal?.aborted) {
			return { exitCode: 130, stdout: "", stderr: "Aborted", cancelled: true };
		}

		const spawnArgv = this.setsidPath
			? [this.setsidPath, "--wait", cmd, ...rest]
			: [cmd, ...rest];

		const proc = Bun.spawn(spawnArgv, {
			stdout: "pipe",
			stderr: "pipe",
			env: options.env ? { ...process.env, ...options.env } : process.env,
		});

		let cancelled = false;
		let timedOut = false;
		let killEscalationTimer: ReturnType<typeof setTimeout> | undefined;

		const terminateTree = (reason: "cancel" | "timeout") => {
			if (reason === "cancel") cancelled = true;
			if (reason === "timeout") timedOut = true;

			if (!killProcessGroup(proc.pid, "SIGTERM")) {
				try {
					proc.kill("SIGTERM");
				} catch {
					// Already exited.
				}
			}

			const graceMs = options.gracePeriodMs ?? DEFAULT_GRACE_MS;
			killEscalationTimer = setTimeout(() => {
				if (!killProcessGroup(proc.pid, "SIGKILL")) {
					try {
						proc.kill("SIGKILL");
					} catch {
						// Already exited.
					}
				}
			}, graceMs);
		};

		const onAbort = () => terminateTree("cancel");
		options.signal?.addEventListener("abort", onAbort, { once: true });

		const timeoutTimer = options.timeoutMs
			? setTimeout(() => terminateTree("timeout"), options.timeoutMs)
			: undefined;

		try {
			const [stdout, stderr, exitCode] = await Promise.all([
				readStreamLines(proc.stdout, "stdout", onLine),
				readStreamLines(proc.stderr, "stderr", onLine),
				proc.exited,
			]);
			return { exitCode, stdout, stderr, cancelled, timedOut };
		} finally {
			options.signal?.removeEventListener("abort", onAbort);
			if (timeoutTimer) clearTimeout(timeoutTimer);
			if (killEscalationTimer) clearTimeout(killEscalationTimer);
		}
	}
}
