/**
 * @file error-handling.ts
 * @description Maps backend `PruneErrorShape` RPC failures into deterministic UI recovery outcomes.
 * @architecture Bridges `#shared/errors.ts` error shapes with feature-level mutation-apply flows and shell alert reporting.
 * @agent_note Add new `ApplyErrorOutcome` variants here when mutation-apply workflows introduce new recoverable error codes.
 */

import {
	extractConfirmationMeta,
	type PruneErrorShape,
} from "#shared/errors.ts";

/** Normalized UI decision for mutation-apply RPC failures. */
export type ApplyErrorOutcome =
	| { kind: "preview-drifted" }
	| { kind: "confirm-large-cross-fs"; crossFsBytes: number }
	| { kind: "low-space-snapshot-fallback"; error: PruneErrorShape }
	| { kind: "report"; error: PruneErrorShape };

/**
 * Classifies a mutation-apply error shape into a deterministic UI outcome.
 * @param error - Structured RPC error returned by a mutation-apply call.
 * @returns Discriminated {@link ApplyErrorOutcome} guiding UI recovery or reporting.
 */
export function resolveApplyErrorOutcome(
	error: PruneErrorShape,
): ApplyErrorOutcome {
	if (error.code === "PreviewDrifted") {
		return { kind: "preview-drifted" };
	}

	if (error.code === "ValidationError") {
		const meta = extractConfirmationMeta(error);
		if (meta?.kind === "confirmLargeCrossFs") {
			return {
				kind: "confirm-large-cross-fs",
				crossFsBytes: meta.crossFsBytes,
			};
		}
	}

	if (error.code === "LowSpace") {
		return { kind: "low-space-snapshot-fallback", error };
	}

	return { kind: "report", error };
}
