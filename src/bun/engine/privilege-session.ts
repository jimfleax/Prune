/**
 * @file privilege-session.ts
 * @description Manages `pkexec` privileged helper sessions, NDJSON IPC framing, lease timeouts, and job-scoped cancellation/progress bridging.
 * @architecture Engine-layer privilege broker in `src/bun/engine/` communicating with `/usr/lib/prune/prune-helper-*` over stdin/stdout NDJSON.
 * @agent_note Never construct shell strings for `pkexec`; all privileged actions must be typed in `HelperActionMap`.
 */

import { randomUUID } from "node:crypto";
import { AppError, type PruneErrorCode } from "#shared/errors.ts";
import {
	type CancelMode,
	isValidSettingValue,
	type JobPhase,
	type PrivilegeStatusDto,
	type SettingsDto,
} from "#shared/schemas/system.ts";
import {
	buildPrivilegedInstallerStdinScript,
	HELPER_INSTALLER_ARGV,
} from "../platform/helper-assets";
import { redactSensitiveText } from "../platform/logger";
import type { EngineEventBus } from "./event-bus";
import type { JobExecutionContext } from "./jobs";

export const MAX_NDJSON_FRAME_BYTES = 65_536;
export const TERMINATE_SIGKILL_GRACE_MS = 500;

/** Privilege helper execution scope (`session` for leased maintenance, `firmware` for fwupd). */
export type HelperScope = "session" | "firmware";

type HelperCommandResult = {
	exitCode: number;
	stdoutLines?: number;
};

/**
 * Compile-time contract mapping each privileged helper action to its allowed
 * execution scope, validated params payload, and result data shape.
 */
export type HelperActionMap = {
	ping: {
		scope: HelperScope;
		params: Record<string, never>;
		result: { pong: boolean };
	};
	journal_vacuum: {
		scope: "session";
		params: { retention?: string };
		result: HelperCommandResult;
	};
	pkg_clean_cache: {
		scope: "session";
		params: {
			manager: "dnf" | "apt" | "pacman" | "zypper";
			mode?: "old" | "all";
		};
		result: HelperCommandResult;
	};
	pkg_remove_orphans: {
		scope: "session";
		params: {
			manager: "dnf" | "apt" | "pacman";
			expected_packages: string[];
		};
		result: HelperCommandResult;
	};
	pkg_upgrade: {
		scope: "session";
		params: {
			manager: "dnf" | "apt" | "pacman" | "flatpak";
			scope?: "system";
			allow_battery?: boolean;
			expected_count?: number;
			preview_digest?: string;
			app_ids?: string[];
		};
		result: HelperCommandResult;
	};
	flatpak_unused_system: {
		scope: "session";
		params: { expected_runtimes: string[] };
		result: HelperCommandResult;
	};
	coredump_clean: {
		scope: "session";
		params: { expected_count: number; preview_digest?: string };
		result: { deletedCount?: number };
	};
	snapshot_create_pre: {
		scope: "session";
		params: {
			tool: "snapper" | "timeshift";
			config?: string;
			job_id: string;
			description?: string;
		};
		result: HelperCommandResult & { snapshotId?: number | string };
	};
	snapshot_create_post: {
		scope: "session";
		params: {
			tool: "snapper" | "timeshift";
			config?: string;
			pre_id?: number;
			job_id: string;
			description?: string;
			failed?: boolean;
		};
		result: HelperCommandResult & { snapshotId?: number | string };
	};
	btrfs_subvolume_list: {
		scope: "session";
		params: { mount_path?: string };
		result: HelperCommandResult;
	};
	fwupd_refresh: {
		scope: "firmware";
		params: Record<string, never>;
		result: HelperCommandResult;
	};
	fwupd_update: {
		scope: "firmware";
		params: {
			device_ids: string[];
			expected_versions: Record<string, string>;
			preview_digest?: string;
		};
		result: HelperCommandResult & { noOp?: boolean };
	};
};

/** Union of all supported privileged helper action names. */
type HelperActionName = keyof HelperActionMap;

/** Subset of `HelperActionName` permitted within helper scope `S`. */
export type HelperActionForScope<S extends HelperScope> = {
	[K in HelperActionName]: [S] extends [HelperActionMap[K]["scope"]]
		? K
		: never;
}[HelperActionName];

interface HelperRequestCallbacks {
	onRequestId?: (reqId: string) => void;
	onPhase?: (phase: JobPhase, cancelMode: CancelMode) => void;
	onProgress?: (pct: number, message: string) => void;
	onLog?: (stream: "stdout" | "stderr", line: string) => void;
	onCancelDeferred?: () => void;
}

/** Typed helper request payload for action `A`, requiring `params` when the action has required fields. */
export type TypedHelperRequest<A extends HelperActionName> =
	A extends HelperActionName
		? { action: A } & (Record<never, never> extends HelperActionMap[A]["params"]
				? { params?: HelperActionMap[A]["params"] }
				: { params: HelperActionMap[A]["params"] }) &
				HelperRequestCallbacks
		: never;

/** Scoped helper executor passed to non-job `runTask` callbacks. */
export interface ScopedHelperExecutor<S extends HelperScope> {
	execute<A extends HelperActionForScope<S>>(
		req: TypedHelperRequest<A>,
	): Promise<HelperActionMap[A]["result"]>;
}

/** Job-bound helper request options adding `AbortSignal` bypass and progress forwarding. */
export type JobHelperRequest<A extends HelperActionName> =
	TypedHelperRequest<A> & {
		allowAfterAbort?: boolean;
		forwardProgress?: boolean;
	};

/** Job-bound scoped helper executor passed to `runJobTask` callbacks. */
export interface JobPrivilegeSession<S extends HelperScope> {
	execute<A extends HelperActionForScope<S>>(
		req: JobHelperRequest<A>,
	): Promise<HelperActionMap[A]["result"]>;
}

export interface HelperRequest extends HelperRequestCallbacks {
	action: string;
	params?: Record<string, unknown>;
}

export interface HelperTransport {
	spawn(scope: HelperScope, helperPath: string): Promise<HelperProcessHandle>;
}

export interface HelperProcessHandle {
	sendLine(jsonLine: string): void;
	onFrame(handler: (frame: Record<string, unknown>) => void): void;
	onExit(handler: (exitCode: number, stderr: string) => void): void;
	close(opts?: { terminate?: boolean }): void;
}

export type HelperInstallerExecutor = (
	script: string,
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

async function defaultInstallHelperViaPkexec(
	script: string,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const proc = Bun.spawn([...HELPER_INSTALLER_ARGV], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "pipe",
	});
	proc.stdin.write(script);
	proc.stdin.end();
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { exitCode, stdout, stderr };
}

interface ActiveRequestWaiter {
	reqId: string;
	req: HelperRequest;
	settle: (
		outcome:
			| { ok: true; data: Record<string, unknown> }
			| { ok: false; error: AppError },
	) => void;
}

const LEASE_MS: Record<SettingsDto["privilegeLeaseTimeout"], number> = {
	"after-task": 0,
	"5m": 5 * 60 * 1000,
	"10m": 10 * 60 * 1000,
	"15m": 15 * 60 * 1000,
};

function classifyPreReadyExit(exitCode: number, rawStderr: string): AppError {
	const cleaned = redactSensitiveText(rawStderr.trim());
	const lower = cleaned.toLowerCase();

	if (exitCode === 126 || lower.includes("not authorized")) {
		return new AppError(
			"PolkitDenied",
			"Polkit authorization was cancelled or denied",
			cleaned || undefined,
		);
	}

	if (
		lower.includes("no such file or directory") ||
		(lower.includes("pkexec") && lower.includes("not found")) ||
		lower.includes("enoent")
	) {
		return new AppError(
			"HelperNotInstalled",
			"Privileged helper or pkexec binary could not be executed",
			cleaned || undefined,
		);
	}

	if (exitCode === 127 || lower.includes("no authentication agent")) {
		return new AppError(
			"AgentMissing",
			"No desktop Polkit authentication agent is running",
			cleaned || undefined,
		);
	}

	return new AppError(
		"CommandFailed",
		`Failed to start privileged helper (${exitCode})`,
		cleaned || undefined,
	);
}

function classifyPostReadyExit(exitCode: number, rawStderr: string): AppError {
	const cleaned = redactSensitiveText(rawStderr.trim());
	if (exitCode === 126) {
		return new AppError(
			"PolkitDenied",
			"Polkit authorization was cancelled or denied",
			cleaned || undefined,
		);
	}
	return new AppError(
		"CommandFailed",
		`Privileged helper exited unexpectedly (${exitCode})`,
		cleaned || undefined,
	);
}

/**
 * Creates a `HelperTransport` spawning a subprocess via `Bun.spawn` over NDJSON stdio.
 * Defaults to `["pkexec", helperPath]` for production privilege escalation.
 */
export function createSubprocessTransport(
	buildArgv: (scope: HelperScope, helperPath: string) => string[] = (
		_scope,
		helperPath,
	) => ["pkexec", helperPath],
	envOverride?: Record<string, string | undefined>,
): HelperTransport {
	return {
		async spawn(scope, helperPath) {
			const proc = Bun.spawn(buildArgv(scope, helperPath), {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "pipe",
				...(envOverride ? { env: { ...process.env, ...envOverride } } : {}),
			});

			const frameHandlers = new Set<(frame: Record<string, unknown>) => void>();
			const exitHandlers = new Set<(code: number, stderr: string) => void>();

			let exited = false;
			let closed = false;
			let terminated = false;
			let sigkillTimer: ReturnType<typeof setTimeout> | undefined;

			const safeKill = (signal: "SIGTERM" | "SIGKILL") => {
				try {
					proc.kill(signal);
				} catch {
					// Ignore already-exited / ESRCH / EPERM errors.
				}
			};

			void proc.exited.then(() => {
				exited = true;
				if (sigkillTimer !== undefined) {
					clearTimeout(sigkillTimer);
					sigkillTimer = undefined;
				}
			});

			const dispatchLine = (raw: string) => {
				const line = raw.trim();
				if (!line) return;
				try {
					const parsed = JSON.parse(line) as Record<string, unknown>;
					for (const cb of frameHandlers) cb(parsed);
				} catch {
					// Ignore malformed stdout lines.
				}
			};

			const stdoutDone = (async () => {
				if (!proc.stdout) return;
				const reader = proc.stdout.getReader();
				const decoder = new TextDecoder();
				let buf = "";
				try {
					while (true) {
						const { value, done } = await reader.read();
						if (done) break;
						buf += decoder.decode(value, { stream: true });
						let nl = buf.indexOf("\n");
						while (nl !== -1) {
							const line = buf.slice(0, nl);
							buf = buf.slice(nl + 1);
							dispatchLine(line);
							nl = buf.indexOf("\n");
						}
					}
					dispatchLine(buf + decoder.decode());
				} catch {
					// Ignore teardown read error.
				} finally {
					reader.releaseLock();
				}
			})();

			const stderrDone = (async () => {
				if (!proc.stderr) return "";
				try {
					return await new Response(proc.stderr).text();
				} catch {
					return "";
				}
			})();

			void (async () => {
				const [code, , stderrText] = await Promise.all([
					proc.exited,
					stdoutDone,
					stderrDone,
				]);
				for (const cb of exitHandlers) cb(code, stderrText);
			})();

			return {
				sendLine(jsonLine: string) {
					proc.stdin?.write(`${jsonLine}\n`);
				},
				onFrame(handler) {
					frameHandlers.add(handler);
				},
				onExit(handler) {
					exitHandlers.add(handler);
				},
				close(opts?: { terminate?: boolean }) {
					if (!closed) {
						closed = true;
						try {
							proc.stdin?.end();
						} catch {
							// Ignore already-closed stdin.
						}
					}
					if (opts?.terminate && !terminated && !exited) {
						terminated = true;
						safeKill("SIGTERM");
						sigkillTimer = setTimeout(() => {
							sigkillTimer = undefined;
							if (!exited) {
								safeKill("SIGKILL");
							}
						}, TERMINATE_SIGKILL_GRACE_MS);
						sigkillTimer.unref?.();
					}
				},
			};
		},
	};
}

export class PrivilegeSessionManager {
	private readonly bus: EngineEventBus;
	private readonly transport: HelperTransport;
	private readonly installerExecutor: HelperInstallerExecutor;
	private helperInstalled = false;
	private helperPath: string | null = null;
	private polkitAgentDetected = false;
	private leaseTimeoutSetting: SettingsDto["privilegeLeaseTimeout"] = "10m";

	private activeHandle: HelperProcessHandle | null = null;
	private activeScope: HelperScope | null = null;
	private expiresAt: number | null = null;
	private idleDeadlineMono: number | null = null;
	private idleTimer: ReturnType<typeof setTimeout> | undefined;
	private commitGuardedActive = false;
	private deferredLockPending = false;
	private inTaskLease = false;
	private activeWaiter: ActiveRequestWaiter | null = null;
	private mutexTail: Promise<void> = Promise.resolve();

	constructor(
		bus: EngineEventBus,
		transport?: HelperTransport,
		installerExecutor?: HelperInstallerExecutor,
	) {
		this.bus = bus;
		this.transport = transport ?? createSubprocessTransport();
		this.installerExecutor = installerExecutor ?? defaultInstallHelperViaPkexec;
	}

	async installHelper(opts: {
		isImmutableOs: boolean;
		hasPkexec: boolean;
	}): Promise<{ updatedFiles: string[] }> {
		if (opts.isImmutableOs) {
			throw new AppError(
				"ImmutableOs",
				"Cannot install helper into /usr/lib/prune/ on an immutable OS; install Prune via a native/layered system package.",
			);
		}
		if (!opts.hasPkexec) {
			throw new AppError(
				"HelperNotInstalled",
				"pkexec binary is missing; install Polkit to enable privileged helper setup.",
			);
		}
		return this.runExclusive(async () => {
			await this.lockInternal({ force: false });
			const script = buildPrivilegedInstallerStdinScript();
			const res = await this.installerExecutor(script);
			if (res.exitCode !== 0) {
				throw classifyPreReadyExit(res.exitCode, res.stderr);
			}
			try {
				const parsed = JSON.parse(res.stdout.trim()) as {
					ok?: boolean;
					updatedFiles?: string[];
				};
				return {
					updatedFiles: Array.isArray(parsed.updatedFiles)
						? parsed.updatedFiles
						: [],
				};
			} catch {
				return { updatedFiles: [] };
			}
		});
	}

	private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
		const prev = this.mutexTail;
		let release!: () => void;
		this.mutexTail = new Promise<void>((r) => {
			release = r;
		});
		return prev.then(fn).finally(() => release());
	}

	configure(opts: {
		helperInstalled: boolean;
		helperPath?: string;
		polkitAgentDetected: boolean;
		leaseTimeout: SettingsDto["privilegeLeaseTimeout"];
	}): void {
		this.helperInstalled = opts.helperInstalled;
		this.helperPath = opts.helperPath ?? null;
		this.polkitAgentDetected = opts.polkitAgentDetected;
		this.leaseTimeoutSetting = isValidSettingValue(
			"privilegeLeaseTimeout",
			opts.leaseTimeout,
		)
			? opts.leaseTimeout
			: "10m";
		this.bus.publishPrivilegeState(this.getStatus());
	}

	getStatus(): PrivilegeStatusDto {
		if (!this.helperInstalled || !this.helperPath) {
			return {
				state: "unavailable",
				scope: null,
				expiresAt: null,
				remainingMs: null,
				helperInstalled: false,
				helperPath: null,
				polkitAgentDetected: this.polkitAgentDetected,
				commitGuardedActive: false,
			};
		}

		const isUnlocked = this.activeHandle !== null;
		const inUse = isUnlocked && Boolean(this.activeWaiter || this.inTaskLease);
		const remainingMs =
			isUnlocked && !inUse && this.idleDeadlineMono !== null
				? Math.max(0, Math.round(this.idleDeadlineMono - performance.now()))
				: null;

		return {
			state: isUnlocked ? "unlocked" : "locked",
			scope: this.activeScope,
			expiresAt: isUnlocked && !inUse ? this.expiresAt : null,
			remainingMs,
			helperInstalled: true,
			helperPath: this.helperPath,
			polkitAgentDetected: this.polkitAgentDetected,
			commitGuardedActive: this.commitGuardedActive,
			inUse,
		};
	}

	cancelRequest(reqId: string): boolean {
		if (!this.activeHandle || this.activeWaiter?.reqId !== reqId) {
			return false;
		}
		if (this.commitGuardedActive) {
			this.activeWaiter.req.onCancelDeferred?.();
			return false;
		}
		try {
			this.activeHandle.sendLine(
				JSON.stringify({
					id: `req_cancel_${randomUUID().slice(0, 6)}`,
					action: "cancel",
					target_id: reqId,
				}),
			);
			return true;
		} catch {
			return false;
		}
	}

	/** Executes a single typed privileged helper action outside a managed job. */
	execute<S extends HelperScope, A extends HelperActionForScope<S>>(
		scope: S,
		req: TypedHelperRequest<A>,
	): Promise<HelperActionMap[A]["result"]> {
		return this.runExclusive(() =>
			this.executeSerialized(scope, req as HelperRequest),
		) as Promise<HelperActionMap[A]["result"]>;
	}

	/**
	 * Executes multiple sequential helper requests as one logical task so 'after-task'
	 * leases prompt only once (e.g. pre-snapshot -> upgrade -> post-snapshot) before closing.
	 */
	runTask<S extends HelperScope, T>(
		scope: S,
		fn: (priv: ScopedHelperExecutor<S>) => Promise<T>,
	): Promise<T> {
		return this.runTaskLease(scope, () =>
			fn({
				execute: (req) =>
					this.executeSerialized(scope, req as HelperRequest) as Promise<
						HelperActionMap[typeof req.action]["result"]
					>,
			}),
		);
	}

	/**
	 * Executes a single typed helper request bound to `ctx.signal`, wiring phases,
	 * logs, commit-guarded `deferCancel()`, and optional progress updates.
	 */
	executeForJob<S extends HelperScope, A extends HelperActionForScope<S>>(
		scope: S,
		ctx: JobExecutionContext,
		req: JobHelperRequest<A>,
	): Promise<HelperActionMap[A]["result"]> {
		if (ctx.signal.aborted && !req.allowAfterAbort) {
			return Promise.reject(
				new AppError("Cancelled", "Privileged operation cancelled"),
			);
		}
		return this.runExclusive(() =>
			this.executeJobSerialized(scope, ctx, req),
		) as Promise<HelperActionMap[A]["result"]>;
	}

	/**
	 * Runs a multi-step privileged task under one session lease with automatic
	 * `ctx.signal` abort binding and cleanup per step.
	 */
	runJobTask<S extends HelperScope, T>(
		scope: S,
		ctx: JobExecutionContext,
		fn: (priv: JobPrivilegeSession<S>) => Promise<T>,
	): Promise<T> {
		return this.runTaskLease(scope, () =>
			fn({
				execute: (req) =>
					this.executeJobSerialized(scope, ctx, req) as Promise<
						HelperActionMap[typeof req.action]["result"]
					>,
			}),
		);
	}

	private runTaskLease<T>(
		scope: HelperScope,
		fn: () => Promise<T>,
	): Promise<T> {
		return this.runExclusive(async () => {
			this.inTaskLease = true;
			try {
				return await fn();
			} finally {
				this.inTaskLease = false;
				await this.finalizeLease(scope);
			}
		});
	}

	private async executeJobSerialized<
		S extends HelperScope,
		A extends HelperActionForScope<S>,
	>(
		scope: S,
		ctx: JobExecutionContext,
		req: JobHelperRequest<A>,
	): Promise<HelperActionMap[A]["result"]> {
		const signal = req.allowAfterAbort ? undefined : ctx.signal;
		if (signal?.aborted) {
			throw new AppError("Cancelled", "Privileged operation cancelled");
		}

		let abortPreReady: (() => void) | undefined;
		let activeReqId: string | null = null;
		const onAbort = () => {
			if (activeReqId && this.activeWaiter?.reqId === activeReqId) {
				this.cancelRequest(activeReqId);
				return;
			}
			abortPreReady?.();
		};

		const mappedReq: HelperRequest = {
			action: req.action,
			params: req.params as Record<string, unknown> | undefined,
			onRequestId: (id) => {
				activeReqId = id;
				req.onRequestId?.(id);
			},
			onPhase: (phase, mode) => {
				ctx.setPhase(phase, req.allowAfterAbort ? undefined : mode);
				req.onPhase?.(phase, mode);
			},
			onLog: (stream, line) => {
				ctx.log(stream, line);
				req.onLog?.(stream, line);
			},
			onCancelDeferred: () => {
				if (!req.allowAfterAbort) {
					ctx.deferCancel();
				}
				req.onCancelDeferred?.();
			},
			onProgress:
				req.forwardProgress || req.onProgress
					? (pct, message) => {
							if (req.forwardProgress) {
								ctx.setProgress(pct);
							}
							req.onProgress?.(pct, message);
						}
					: undefined,
		};

		signal?.addEventListener("abort", onAbort, { once: true });
		try {
			return (await this.executeSerialized(scope, mappedReq, {
				signal,
				registerPreReadyAbort: (abortFn) => {
					abortPreReady = abortFn;
				},
			})) as HelperActionMap[A]["result"];
		} finally {
			abortPreReady = undefined;
			signal?.removeEventListener("abort", onAbort);
		}
	}

	private async executeSerialized(
		scope: HelperScope,
		req: HelperRequest,
		abortHooks?: {
			signal?: AbortSignal;
			registerPreReadyAbort?: (abortFn: (() => void) | undefined) => void;
		},
	): Promise<Record<string, unknown>> {
		if (!this.helperInstalled || !this.helperPath) {
			throw new AppError(
				"HelperNotInstalled",
				"Privileged helper is not installed under /usr/lib/prune/ (refusing to run repo scripts via pkexec)",
			);
		}

		const reqId = `req_${randomUUID().slice(0, 8)}`;
		const serialized = JSON.stringify({
			id: reqId,
			action: req.action,
			params: req.params ?? {},
		});
		if (Buffer.byteLength(`${serialized}\n`, "utf8") > MAX_NDJSON_FRAME_BYTES) {
			throw new AppError(
				"ValidationError",
				`Privileged request exceeds ${MAX_NDJSON_FRAME_BYTES} byte NDJSON frame limit`,
			);
		}

		const targetPath =
			scope === "firmware"
				? this.helperPath.replace(
						/prune-helper-session$/,
						"prune-helper-firmware",
					)
				: this.helperPath;

		// Firmware always requires a fresh auth_admin session; session scope can reuse unlocked lease.
		if (
			scope === "firmware" ||
			this.activeScope !== scope ||
			!this.activeHandle
		) {
			await this.lockInternal({ force: true });
			await this.openSession(scope, targetPath, abortHooks);
		}

		if (abortHooks?.signal?.aborted) {
			throw new AppError("Cancelled", "Privileged operation cancelled");
		}

		const handle = this.activeHandle;
		if (!handle) {
			throw new AppError("InternalError", "Privilege helper failed to start");
		}

		this.clearIdleTimer();
		this.expiresAt = null;
		this.idleDeadlineMono = null;
		req.onRequestId?.(reqId);

		let result: Record<string, unknown>;
		try {
			result = await new Promise<Record<string, unknown>>((resolve, reject) => {
				let settled = false;
				this.activeWaiter = {
					reqId,
					req,
					settle: (outcome) => {
						if (settled) return;
						settled = true;
						this.activeWaiter = null;
						if (this.commitGuardedActive) {
							this.commitGuardedActive = false;
						}
						this.bus.publishPrivilegeState(this.getStatus());
						if (outcome.ok) {
							resolve(outcome.data);
						} else {
							reject(outcome.error);
						}
					},
				};
				this.bus.publishPrivilegeState(this.getStatus());

				try {
					handle.sendLine(serialized);
				} catch (sendErr) {
					this.activeWaiter?.settle({
						ok: false,
						error: new AppError(
							"CommandFailed",
							redactSensitiveText(
								sendErr instanceof Error ? sendErr.message : String(sendErr),
							),
						),
					});
				}
			});
		} finally {
			if (!this.inTaskLease) {
				await this.finalizeLease(scope);
			}
		}

		return result;
	}

	async lock(opts: { force?: boolean } = {}): Promise<PrivilegeStatusDto> {
		if (this.commitGuardedActive && !opts.force) {
			throw new AppError(
				"CommitGuarded",
				"Cannot lock privilege session while a critical commit is in progress",
			);
		}
		if ((this.inTaskLease || this.activeWaiter) && !opts.force) {
			this.deferredLockPending = true;
			throw new AppError(
				"LockBusy",
				"Privilege session is currently in use; auto-lock has been queued after the active task finishes",
			);
		}
		return this.runExclusive(() => this.lockInternal(opts));
	}

	private async lockInternal(
		opts: { force?: boolean } = {},
	): Promise<PrivilegeStatusDto> {
		if (this.commitGuardedActive && !opts.force) {
			throw new AppError(
				"CommitGuarded",
				"Cannot lock privilege session while a critical commit is in progress",
			);
		}
		const handle = this.resetSessionState();

		if (handle) {
			try {
				handle.sendLine(
					JSON.stringify({ id: "req_shutdown", action: "shutdown" }),
				);
			} catch {
				// Ignore write failure.
			}
			handle.close();
		}
		const status = this.getStatus();
		this.bus.publishPrivilegeState(status);
		return status;
	}

	private async openSession(
		scope: HelperScope,
		targetPath: string,
		abortHooks?: {
			signal?: AbortSignal;
			registerPreReadyAbort?: (abortFn: (() => void) | undefined) => void;
		},
	): Promise<void> {
		if (abortHooks?.signal?.aborted) {
			throw new AppError(
				"Cancelled",
				"Operation cancelled before helper spawn",
			);
		}

		let aborted = false;
		let spawnedHandle: HelperProcessHandle | null = null;
		let settleOpen: ((err?: AppError) => void) | undefined;

		const cleanupOrphan = (handle: HelperProcessHandle | null) => {
			if (!handle) return;
			try {
				handle.close({ terminate: true });
			} catch {
				// Ignore close failure on orphaned handle.
			}
		};

		const abortPreReady = () => {
			if (aborted) return;
			aborted = true;
			cleanupOrphan(spawnedHandle);
			settleOpen?.(
				new AppError("Cancelled", "Operation cancelled while starting helper"),
			);
		};

		abortHooks?.registerPreReadyAbort?.(abortPreReady);
		try {
			const spawnPromise = this.transport.spawn(scope, targetPath);
			spawnPromise.catch(() => {});

			const handle = await new Promise<HelperProcessHandle>(
				(resolve, reject) => {
					settleOpen = (err) => {
						if (err) reject(err);
					};
					spawnPromise.then(
						(h) => {
							if (aborted) {
								cleanupOrphan(h);
								return;
							}
							spawnedHandle = h;
							resolve(h);
						},
						(err) => {
							if (!aborted) reject(err);
						},
					);
				},
			);

			if (aborted || abortHooks?.signal?.aborted) {
				aborted = true;
				cleanupOrphan(handle);
				throw new AppError(
					"Cancelled",
					"Operation cancelled while starting helper",
				);
			}

			await new Promise<void>((resolve, reject) => {
				let readySettled = false;
				settleOpen = (err) => {
					if (readySettled) return;
					readySettled = true;
					if (err) {
						reject(err);
					} else {
						resolve();
					}
				};

				handle.onFrame((frame) => {
					if (!readySettled) {
						if (aborted) return;
						if (frame.type === "ready") {
							readySettled = true;
							this.activeHandle = handle;
							this.activeScope = scope;
							this.scheduleIdleLock();
							this.bus.publishPrivilegeState(this.getStatus());
							resolve();
						}
						return;
					}

					if (aborted || this.activeHandle !== handle) return;

					const waiter = this.activeWaiter;
					if (!waiter) return;

					if (frame.type === "cancel_deferred" && frame.id === waiter.reqId) {
						this.commitGuardedActive = true;
						this.bus.publishPrivilegeState(this.getStatus());
						waiter.req.onCancelDeferred?.();
						return;
					}

					// Correlate both request-ID frames and id:'unknown' validation errors to active waiter.
					if (frame.id !== waiter.reqId && frame.id !== "unknown") return;

					if (frame.type === "phase") {
						const cancelMode = (frame.cancel_mode as CancelMode) ?? "immediate";
						const nowGuarded = cancelMode === "commit-guarded";
						if (this.commitGuardedActive !== nowGuarded) {
							this.commitGuardedActive = nowGuarded;
							this.bus.publishPrivilegeState(this.getStatus());
						}
						waiter.req.onPhase?.(frame.phase as JobPhase, cancelMode);
					} else if (frame.type === "progress") {
						waiter.req.onProgress?.(
							Number(frame.pct ?? 0),
							redactSensitiveText(String(frame.message ?? "")),
						);
					} else if (frame.type === "log") {
						waiter.req.onLog?.(
							(frame.stream as "stdout" | "stderr") ?? "stdout",
							redactSensitiveText(String(frame.line ?? "")),
						);
					} else if (frame.type === "result") {
						waiter.settle({
							ok: true,
							data: (frame.data as Record<string, unknown>) ?? {},
						});
					} else if (frame.type === "error") {
						const code = (frame.code as PruneErrorCode) ?? "CommandFailed";
						const message = redactSensitiveText(
							String(frame.message ?? "Helper command failed"),
						);
						waiter.settle({
							ok: false,
							error: new AppError(code, message),
						});
					}
				});

				handle.onExit((exitCode, stderr) => {
					if (!readySettled) {
						readySettled = true;
						if (aborted) {
							reject(
								new AppError(
									"Cancelled",
									"Operation cancelled while starting helper",
								),
							);
							return;
						}
						reject(classifyPreReadyExit(exitCode, stderr));
						return;
					}

					if (aborted || this.activeHandle !== handle) return;

					const waiter = this.activeWaiter;
					this.resetSessionState();
					this.bus.publishPrivilegeState(this.getStatus());

					if (waiter) {
						waiter.settle({
							ok: false,
							error: classifyPostReadyExit(exitCode, stderr),
						});
					}
				});

				if (aborted || abortHooks?.signal?.aborted) {
					aborted = true;
					cleanupOrphan(handle);
					settleOpen(
						new AppError(
							"Cancelled",
							"Operation cancelled while starting helper",
						),
					);
				}
			});
		} finally {
			abortHooks?.registerPreReadyAbort?.(undefined);
		}
	}

	private resetSessionState(): HelperProcessHandle | null {
		this.clearIdleTimer();
		const handle = this.activeHandle;
		this.activeHandle = null;
		this.activeScope = null;
		this.expiresAt = null;
		this.idleDeadlineMono = null;
		this.commitGuardedActive = false;
		return handle;
	}

	private async finalizeLease(scope: HelperScope): Promise<void> {
		if (
			scope === "firmware" ||
			this.leaseTimeoutSetting === "after-task" ||
			this.deferredLockPending ||
			this.activeHandle === null
		) {
			this.deferredLockPending = false;
			await this.lockInternal({ force: true });
		} else {
			this.scheduleIdleLock();
		}
	}

	private scheduleIdleLock(): void {
		this.clearIdleTimer();
		if (this.activeHandle === null) {
			this.expiresAt = null;
			this.idleDeadlineMono = null;
			this.bus.publishPrivilegeState(this.getStatus());
			return;
		}
		const ttl = Object.hasOwn(LEASE_MS, this.leaseTimeoutSetting)
			? (LEASE_MS[this.leaseTimeoutSetting] ?? LEASE_MS["10m"])
			: LEASE_MS["10m"];
		if (ttl <= 0) {
			this.expiresAt = null;
			this.idleDeadlineMono = null;
			this.bus.publishPrivilegeState(this.getStatus());
			return;
		}
		this.expiresAt = Date.now() + ttl;
		this.idleDeadlineMono = performance.now() + ttl;
		this.bus.publishPrivilegeState(this.getStatus());
		this.idleTimer = setTimeout(() => {
			this.idleTimer = undefined;
			if (this.commitGuardedActive || this.activeWaiter || this.inTaskLease) {
				this.deferredLockPending = true;
				return;
			}
			void this.lock({ force: false }).catch(() => {
				// Ignore CommitGuarded rejection if race occurred right at timer boundary.
			});
		}, ttl);
		this.idleTimer.unref?.();
	}

	private clearIdleTimer(): void {
		if (this.idleTimer) {
			clearTimeout(this.idleTimer);
			this.idleTimer = undefined;
		}
	}
}
