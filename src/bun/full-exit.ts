/**
 * @file full-exit.ts
 * @description Single-flight coordinator for full application shutdown, tray/lock teardown, and commit-guarded abort recovery.
 * @architecture Main-process lifecycle helper in `src/bun/` used by `src/bun/index.ts` for tray "Quit" and window close exit paths.
 * @agent_note Once `deps.shutdown` returns `true`, `inFlightExit` remains latched so subsequent exit triggers are no-ops.
 */

import type { ShutdownOptions } from "#bun/runtime.ts";

/** Dependencies injected into `createFullExitHandler` for shutdown, tray, lock, and process exit. */
export interface FullExitDeps {
	shutdown: (opts?: ShutdownOptions) => Promise<boolean>;
	syncTray: () => void;
	removeTray: () => void;
	releaseLock: () => Promise<void>;
	exit: (code: number) => void;
	shouldAbortAfterCommit: () => boolean;
}

/**
 * Creates a single-flight coordinator for full application exit so concurrent
 * shutdown triggers share one in-flight sequence, aborting cleanly if a
 * commit-guarded job is interrupted by window reopen, and latching once closed.
 */
export function createFullExitHandler(deps: FullExitDeps): () => Promise<void> {
	let inFlightExit: Promise<void> | null = null;

	return (): Promise<void> => {
		if (inFlightExit !== null) {
			return inFlightExit;
		}

		inFlightExit = (async () => {
			let closed: boolean;
			try {
				closed = await deps.shutdown({
					onCommitDeferred: () => deps.syncTray(),
					shouldAbortAfterCommit: () => deps.shouldAbortAfterCommit(),
				});
			} catch (err) {
				inFlightExit = null;
				throw err;
			}

			if (!closed) {
				// DB remains open on reopen-abort; allow future exit attempts.
				inFlightExit = null;
				deps.syncTray();
				return;
			}

			// Do not clear inFlightExit once closed === true so post-close calls remain latched.
			deps.removeTray();
			await deps.releaseLock();
			deps.exit(0);
		})();

		return inFlightExit;
	};
}
