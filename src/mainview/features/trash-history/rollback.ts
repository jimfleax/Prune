/**
 * @file rollback.ts
 * @description Pure helper that resolves Snapper or Timeshift rollback CLI commands from update history records.
 * @architecture Domain helper in `src/mainview/features/trash-history/` used by `TrashHistoryPanel` and tested by `rollback.test.ts`.
 * @agent_note Prefers persisted `inspector.notes` command hints before synthesizing from `SystemCapabilities` and `rollbackRef`.
 */
import type {
	ActionHistoryDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";

export type RollbackHistoryItem = Pick<
	ActionHistoryDto,
	"domain" | "rollbackRef" | "inspector"
>;

export type RollbackCapabilities = Pick<
	SystemCapabilities,
	"snapperConfig" | "snapshotTools"
>;

const ROLLBACK_COMMAND_RE = /^(?:sudo|pkexec)\s+|^(?:snapper|timeshift)\b/;

function extractPersistedRollbackHint(notes?: string): string | null {
	const trimmed = notes?.trim();
	if (!trimmed || !ROLLBACK_COMMAND_RE.test(trimmed)) {
		return null;
	}
	return trimmed;
}

function isSnapperRollbackRef(
	ref: string,
	capabilities?: RollbackCapabilities | null,
): boolean {
	if (ref.includes("..")) {
		return true;
	}
	const tools = capabilities?.snapshotTools ?? [];
	const hasSnapper = tools.includes("snapper");
	const hasTimeshift = tools.includes("timeshift");
	if (hasSnapper && !hasTimeshift) {
		return true;
	}
	if (hasTimeshift && !hasSnapper) {
		return false;
	}
	return /^\d+$/.test(ref);
}

function formatSnapperRollback(
	ref: string,
	snapperConfig?: string | null,
): string {
	const config = snapperConfig?.trim();
	const configArg = config ? `-c ${config} ` : "";
	return `sudo snapper ${configArg}undochange ${ref}`;
}

/**
 * Resolves the terminal rollback CLI command for an update history entry,
 * preferring persisted `inspector.notes` hints before synthesizing from
 * capabilities and `rollbackRef`.
 */
export function buildRollbackCommand(
	item: RollbackHistoryItem,
	capabilities?: RollbackCapabilities | null,
): string | null {
	if (item.domain !== "updates") {
		return null;
	}
	const ref = item.rollbackRef?.trim();
	if (!ref) {
		return null;
	}

	const persistedHint = extractPersistedRollbackHint(item.inspector.notes);
	if (persistedHint) {
		return persistedHint;
	}

	if (isSnapperRollbackRef(ref, capabilities)) {
		return formatSnapperRollback(ref, capabilities?.snapperConfig);
	}

	return `sudo timeshift --restore --snapshot '${ref}'`;
}
