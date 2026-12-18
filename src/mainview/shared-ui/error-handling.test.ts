/**
 * @file error-handling.test.ts
 * @description Unit tests for `resolveApplyErrorOutcome` mapping RPC error shapes to UI outcomes.
 * @architecture Tests pure error-classification logic in `./error-handling` using `PruneErrorShape` fixtures.
 * @agent_note Keep both typed `meta` and legacy JSON `details` confirmation error cases covered.
 */

import { describe, expect, test } from "bun:test";
import type { PruneErrorShape } from "#shared/errors.ts";
import { resolveApplyErrorOutcome } from "./error-handling";

describe("resolveApplyErrorOutcome", () => {
	test("maps PreviewDrifted to preview-drifted", () => {
		const error: PruneErrorShape = {
			code: "PreviewDrifted",
			message: "Files changed since preview",
		};
		expect(resolveApplyErrorOutcome(error)).toEqual({
			kind: "preview-drifted",
		});
	});

	test("maps ValidationError with typed or legacy confirmLargeCrossFs meta", () => {
		const typedError: PruneErrorShape = {
			code: "ValidationError",
			message: "Confirmation required",
			meta: { kind: "confirmLargeCrossFs", crossFsBytes: 2_500_000_000 },
		};
		expect(resolveApplyErrorOutcome(typedError)).toEqual({
			kind: "confirm-large-cross-fs",
			crossFsBytes: 2_500_000_000,
		});

		const legacyError: PruneErrorShape = {
			code: "ValidationError",
			message: "Confirmation required",
			details: JSON.stringify({
				reason: "confirmLargeCrossFs",
				crossFsBytes: 1_234_567,
			}),
		};
		expect(resolveApplyErrorOutcome(legacyError)).toEqual({
			kind: "confirm-large-cross-fs",
			crossFsBytes: 1_234_567,
		});
	});

	test("falls back to generic report for ValidationError without confirmation meta", () => {
		const error: PruneErrorShape = {
			code: "ValidationError",
			message: "Invalid path",
		};
		expect(resolveApplyErrorOutcome(error)).toEqual({
			kind: "report",
			error,
		});
	});

	test("maps LowSpace to low-space-snapshot-fallback preserving error", () => {
		const error: PruneErrorShape = {
			code: "LowSpace",
			message: "Less than 5 GB free for snapshot",
		};
		expect(resolveApplyErrorOutcome(error)).toEqual({
			kind: "low-space-snapshot-fallback",
			error,
		});
	});

	test("maps generic errors to report", () => {
		const error: PruneErrorShape = {
			code: "PolkitDenied",
			message: "Cancelled by user",
		};
		expect(resolveApplyErrorOutcome(error)).toEqual({
			kind: "report",
			error,
		});
	});
});
