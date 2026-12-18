/**
 * @file errors.test.ts
 * @description Unit tests for shared typed error constructors, RPC error normalization, and confirmation metadata extraction.
 * @architecture Validates `src/shared/errors.ts` contracts used across both main and webview processes.
 * @agent_note Run via `bun run test`; keep tests aligned with any new `PruneErrorCode` or `PruneErrorMeta` variants.
 */

import { describe, expect, test } from "bun:test";
import {
	AppError,
	assertNonEmptyPath,
	err,
	extractConfirmationMeta,
	isFatalPrivilegeOrCancelError,
	ok,
	type PruneErrorCode,
	type PruneErrorMeta,
	type PruneErrorShape,
	toRpcError,
} from "./errors";

describe("shared typed errors & confirmation protocol", () => {
	test("err() preserves legacy positional arguments without meta", () => {
		const minimal = err("NotFound", "Missing item");
		expect(minimal).toEqual({
			ok: false,
			error: {
				code: "NotFound",
				message: "Missing item",
				details: undefined,
				recoverable: true,
			},
		});
		if (!minimal.ok) {
			expect(minimal.error.meta).toBeUndefined();
		}

		const detailed = err("CommandFailed", "Boom", "exit 1", false);
		expect(detailed).toEqual({
			ok: false,
			error: {
				code: "CommandFailed",
				message: "Boom",
				details: "exit 1",
				recoverable: false,
			},
		});
		if (!detailed.ok) {
			expect(detailed.error.meta).toBeUndefined();
		}
	});

	test("err() attaches optional typed meta when provided", () => {
		const meta: PruneErrorMeta = {
			kind: "confirmLargeCrossFs",
			crossFsBytes: 2_500_000_000,
		};
		const result = err(
			"ValidationError",
			"Large cross-filesystem move",
			undefined,
			true,
			meta,
		);

		expect(result).toEqual({
			ok: false,
			error: {
				code: "ValidationError",
				message: "Large cross-filesystem move",
				details: undefined,
				recoverable: true,
				meta,
			},
		});
	});

	test("AppError preserves legacy constructor args and exposes optional meta in toShape()", () => {
		const legacy = new AppError("Timeout", "Timed out", "after 5s", false);
		expect(legacy.code).toBe("Timeout");
		expect(legacy.message).toBe("Timed out");
		expect(legacy.details).toBe("after 5s");
		expect(legacy.recoverable).toBe(false);
		expect(legacy.meta).toBeUndefined();
		expect(legacy.toShape()).toEqual({
			code: "Timeout",
			message: "Timed out",
			details: "after 5s",
			recoverable: false,
		});

		const meta: PruneErrorMeta = {
			kind: "confirmLargeCrossFs",
			crossFsBytes: 1_500_000_000,
		};
		const withMeta = new AppError(
			"ValidationError",
			"Confirm move",
			"cross-fs",
			true,
			meta,
		);
		expect(withMeta.meta).toEqual(meta);
		expect(withMeta.toShape()).toEqual({
			code: "ValidationError",
			message: "Confirm move",
			details: "cross-fs",
			recoverable: true,
			meta,
		});
	});

	test("toRpcError maps AppError with meta, standard Error, and unknown values", () => {
		const meta: PruneErrorMeta = {
			kind: "confirmLargeCrossFs",
			crossFsBytes: 3_000_000_000,
		};
		const appErr = new AppError(
			"ValidationError",
			"Needs confirmation",
			"details",
			false,
			meta,
		);
		expect(toRpcError<string>(appErr)).toEqual({
			ok: false,
			error: {
				code: "ValidationError",
				message: "Needs confirmation",
				details: "details",
				recoverable: false,
				meta,
			},
		});

		expect(toRpcError(new Error("boom"))).toEqual({
			ok: false,
			error: {
				code: "InternalError",
				message: "boom",
				details: undefined,
				recoverable: true,
			},
		});

		expect(toRpcError("raw failure")).toEqual({
			ok: false,
			error: {
				code: "InternalError",
				message: "raw failure",
				details: undefined,
				recoverable: true,
			},
		});

		expect(toRpcError(42)).toEqual({
			ok: false,
			error: {
				code: "InternalError",
				message: "42",
				details: undefined,
				recoverable: true,
			},
		});

		expect(toRpcError(null)).toEqual({
			ok: false,
			error: {
				code: "InternalError",
				message: "null",
				details: undefined,
				recoverable: true,
			},
		});
	});

	test("isFatalPrivilegeOrCancelError returns true only for fatal privilege or cancel AppErrors", () => {
		const fatalCodes: PruneErrorCode[] = [
			"PolkitDenied",
			"AgentMissing",
			"HelperNotInstalled",
			"Cancelled",
		];
		for (const code of fatalCodes) {
			expect(isFatalPrivilegeOrCancelError(new AppError(code, "fatal"))).toBe(
				true,
			);
		}

		const nonFatalCodes: PruneErrorCode[] = [
			"ValidationError",
			"LockBusy",
			"ImmutableOs",
			"LowSpace",
			"BatteryLow",
			"AcRequired",
			"CommitGuarded",
			"PreviewDrifted",
			"QueueFull",
			"NotFound",
			"Timeout",
			"CommandFailed",
			"InternalError",
		];
		for (const code of nonFatalCodes) {
			expect(
				isFatalPrivilegeOrCancelError(new AppError(code, "non-fatal")),
			).toBe(false);
		}

		expect(isFatalPrivilegeOrCancelError(new Error("PolkitDenied"))).toBe(
			false,
		);
		expect(
			isFatalPrivilegeOrCancelError({
				code: "PolkitDenied",
				message: "plain object",
			}),
		).toBe(false);
		expect(isFatalPrivilegeOrCancelError(null)).toBe(false);
		expect(isFatalPrivilegeOrCancelError(undefined)).toBe(false);
	});

	test("extractConfirmationMeta prefers error.meta over legacy details JSON", () => {
		const shape: PruneErrorShape = {
			code: "ValidationError",
			message: "Confirm required",
			details: JSON.stringify({
				reason: "confirmLargeCrossFs",
				crossFsBytes: 999,
			}),
			meta: {
				kind: "confirmLargeCrossFs",
				crossFsBytes: 2_048_000_000,
			},
		};

		expect(extractConfirmationMeta(shape)).toEqual({
			kind: "confirmLargeCrossFs",
			crossFsBytes: 2_048_000_000,
		});
	});

	test("extractConfirmationMeta falls back to parsing legacy JSON details when meta is absent", () => {
		const legacyShape: PruneErrorShape = {
			code: "ValidationError",
			message: "Confirm required",
			details: JSON.stringify({
				reason: "confirmLargeCrossFs",
				crossFsBytes: 1_234_567_890,
			}),
		};

		expect(extractConfirmationMeta(legacyShape)).toEqual({
			kind: "confirmLargeCrossFs",
			crossFsBytes: 1_234_567_890,
		});

		const legacyWithoutBytes: PruneErrorShape = {
			code: "ValidationError",
			message: "Confirm required",
			details: JSON.stringify({ reason: "confirmLargeCrossFs" }),
		};
		expect(extractConfirmationMeta(legacyWithoutBytes)).toEqual({
			kind: "confirmLargeCrossFs",
			crossFsBytes: 0,
		});
	});

	test("extractConfirmationMeta returns null for missing, non-JSON, or unrelated details", () => {
		expect(
			extractConfirmationMeta({
				code: "ValidationError",
				message: "No details",
			}),
		).toBeNull();

		expect(
			extractConfirmationMeta({
				code: "ValidationError",
				message: "Plain text",
				details: "not valid json {",
			}),
		).toBeNull();

		expect(
			extractConfirmationMeta({
				code: "ValidationError",
				message: "Unrelated JSON",
				details: JSON.stringify({ reason: "somethingElse", crossFsBytes: 100 }),
			}),
		).toBeNull();

		expect(
			extractConfirmationMeta({
				code: "ValidationError",
				message: "Primitive JSON",
				details: "null",
			}),
		).toBeNull();

		expect(
			extractConfirmationMeta({
				code: "ValidationError",
				message: "Array JSON",
				details: "[1, 2, 3]",
			}),
		).toBeNull();

		expect(ok(true)).toEqual({ ok: true, data: true });
	});

	test("assertNonEmptyPath rejects empty, whitespace, and non-string paths without trimming valid spaced paths", () => {
		for (const bad of ["", "   ", "\t\n", null as never, undefined as never]) {
			let caught: unknown;
			try {
				assertNonEmptyPath(bad);
			} catch (e) {
				caught = e;
			}
			expect(caught).toBeInstanceOf(AppError);
			expect((caught as AppError).code).toBe("ValidationError");
			expect((caught as AppError).message).toBe("Path must not be empty");
		}

		let customErr: unknown;
		try {
			assertNonEmptyPath("  ", "Target path");
		} catch (e) {
			customErr = e;
		}
		expect(customErr).toBeInstanceOf(AppError);
		expect((customErr as AppError).code).toBe("ValidationError");
		expect((customErr as AppError).message).toBe(
			"Target path must not be empty",
		);

		expect(() => assertNonEmptyPath(" /tmp/spaced ")).not.toThrow();
		expect(() => assertNonEmptyPath(" space file.txt ")).not.toThrow();
		expect(() => assertNonEmptyPath("rel/file")).not.toThrow();
	});
});
