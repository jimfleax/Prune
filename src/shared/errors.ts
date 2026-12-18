/**
 * @file errors.ts
 * @description Shared typed error codes, `AppError` class, `RpcResult` envelope helpers, and confirmation metadata extractors.
 * @architecture Process-neutral error contract in `src/shared/` imported by both `src/bun/` backend services and `src/mainview/` UI.
 * @agent_note Keep zero Bun/Node/DOM imports here; update `FATAL_PRIVILEGE_OR_CANCEL_CODES` if new privilege or cancellation codes are added.
 */

/** Canonical error codes returned across Prune RPC boundaries. */
export type PruneErrorCode =
	| "ValidationError"
	| "PolkitDenied"
	| "AgentMissing"
	| "HelperNotInstalled"
	| "LockBusy"
	| "ImmutableOs"
	| "LowSpace"
	| "BatteryLow"
	| "AcRequired"
	| "CommitGuarded"
	| "PreviewDrifted"
	| "QueueFull"
	| "NotFound"
	| "Cancelled"
	| "Timeout"
	| "CommandFailed"
	| "InternalError";

/** Typed, extensible discriminated union for structured error metadata. */
export type PruneErrorMeta = {
	kind: "confirmLargeCrossFs";
	crossFsBytes: number;
};

/** Serializable error payload inside an `RpcResult` failure envelope. */
export interface PruneErrorShape {
	code: PruneErrorCode;
	message: string;
	details?: string;
	recoverable?: boolean;
	meta?: PruneErrorMeta;
}

/** Discriminated result envelope returned by all Prune RPC handlers. */
export type RpcResult<T> =
	{ ok: true; data: T } | { ok: false; error: PruneErrorShape };

/**
 * Wraps a successful payload in an `RpcResult` envelope.
 * @param data - The success value to return.
 * @returns An `ok: true` result envelope.
 */
export function ok<T>(data: T): RpcResult<T> {
	return { ok: true, data };
}

/**
 * Constructs a failed `RpcResult` envelope.
 * @param code - Canonical `PruneErrorCode`.
 * @param message - Human-readable error summary.
 * @param details - Optional technical details or stderr output.
 * @param recoverable - Whether the user can retry or recover from this error.
 * @param meta - Optional structured metadata for interactive confirmation flows.
 * @returns An `ok: false` result envelope.
 */
export function err<T = never>(
	code: PruneErrorCode,
	message: string,
	details?: string,
	recoverable = true,
	meta?: PruneErrorMeta,
): RpcResult<T> {
	return {
		ok: false,
		error: {
			code,
			message,
			details,
			recoverable,
			...(meta !== undefined ? { meta } : {}),
		},
	};
}

/** Structured application error that maps cleanly to `PruneErrorShape` across RPC. */
export class AppError extends Error {
	readonly code: PruneErrorCode;
	readonly details?: string;
	readonly recoverable: boolean;
	readonly meta?: PruneErrorMeta;

	constructor(
		code: PruneErrorCode,
		message: string,
		details?: string,
		recoverable = true,
		meta?: PruneErrorMeta,
	) {
		super(message);
		this.name = "AppError";
		this.code = code;
		this.details = details;
		this.recoverable = recoverable;
		this.meta = meta;
	}

	toShape(): PruneErrorShape {
		return {
			code: this.code,
			message: this.message,
			details: this.details,
			recoverable: this.recoverable,
			...(this.meta !== undefined ? { meta: this.meta } : {}),
		};
	}
}

const FATAL_PRIVILEGE_OR_CANCEL_CODES: ReadonlySet<PruneErrorCode> = new Set([
	"PolkitDenied",
	"AgentMissing",
	"HelperNotInstalled",
	"Cancelled",
]);

/** Maps an unknown thrown value into a normalized `RpcResult` error envelope. */
export function toRpcError<T = never>(error: unknown): RpcResult<T> {
	if (error instanceof AppError) {
		return err(
			error.code,
			error.message,
			error.details,
			error.recoverable,
			error.meta,
		);
	}
	if (error instanceof Error) {
		return err("InternalError", error.message);
	}
	return err("InternalError", String(error));
}

/** Returns true when `error` is an `AppError` indicating Polkit/helper failure or cancellation. */
export function isFatalPrivilegeOrCancelError(error: unknown): boolean {
	return (
		error instanceof AppError && FATAL_PRIVILEGE_OR_CANCEL_CODES.has(error.code)
	);
}

/**
 * Extracts typed confirmation metadata from `error.meta`, falling back to
 * legacy JSON `details` (`{ reason: "confirmLargeCrossFs", crossFsBytes }`)
 * only when `meta` is absent.
 */
export function extractConfirmationMeta(
	error: PruneErrorShape,
): PruneErrorMeta | null {
	if (error.meta !== undefined) {
		return error.meta;
	}
	if (!error.details) {
		return null;
	}
	try {
		const parsed: unknown = JSON.parse(error.details);
		if (
			typeof parsed !== "object" ||
			parsed === null ||
			Array.isArray(parsed)
		) {
			return null;
		}
		const record = parsed as Record<string, unknown>;
		if (
			record.kind !== "confirmLargeCrossFs" &&
			record.reason !== "confirmLargeCrossFs"
		) {
			return null;
		}
		const rawBytes = record.crossFsBytes;
		const crossFsBytes =
			typeof rawBytes === "number" && Number.isFinite(rawBytes) && rawBytes >= 0
				? rawBytes
				: 0;
		return {
			kind: "confirmLargeCrossFs",
			crossFsBytes,
		};
	} catch {
		return null;
	}
}

/** Validates that a raw filesystem path is a non-empty, non-whitespace string without trimming valid paths. */
export function assertNonEmptyPath(rawPath: string, label = "Path"): void {
	if (typeof rawPath !== "string" || rawPath.trim().length === 0) {
		throw new AppError("ValidationError", `${label} must not be empty`);
	}
}
