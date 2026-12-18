/**
 * @file instance-lock.ts
 * @description Single-instance Unix domain socket lock that notifies an already-running Prune window to activate.
 * @architecture Engine-layer lifecycle utility in `src/bun/engine/` used by `src/bun/index.ts` during app startup.
 * @agent_note Socket is placed under `$XDG_RUNTIME_DIR/prune/instance.sock` (or `resolvePruneDataDir()`) with `0700` directory permissions.
 */

import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { resolvePruneDataDir } from "./db";

function resolveInstanceSocketPath(): string {
	const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
	const base =
		runtimeDir && runtimeDir.length > 0
			? join(runtimeDir, "prune")
			: resolvePruneDataDir();
	return join(base, "instance.sock");
}

/** Handle returned by `acquireInstanceLock` indicating lock ownership and providing cleanup. */
export interface InstanceLockHandle {
	acquired: boolean;
	socketPath: string;
	release: () => Promise<void>;
}

function tryNotifyExistingInstance(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		if (!existsSync(socketPath)) {
			resolve(false);
			return;
		}
		const client = createConnection(socketPath);
		let settled = false;
		const finish = (ok: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			client.destroy();
			resolve(ok);
		};
		const timer = setTimeout(() => finish(false), 300);
		client.once("connect", () => {
			client.write("activate\n", () => finish(true));
		});
		client.once("error", () => finish(false));
	});
}

/**
 * Attempts to acquire the single-instance Unix socket lock, or signals the existing instance to activate.
 * @param onActivate - Callback invoked when a second instance sends an `"activate"` message.
 * @param socketPath - Optional override for the Unix socket path (used in tests).
 * @returns An `InstanceLockHandle` with `acquired: true` if this process owns the lock.
 */
export async function acquireInstanceLock(
	onActivate?: () => void,
	socketPath: string = resolveInstanceSocketPath(),
): Promise<InstanceLockHandle> {
	const existing = await tryNotifyExistingInstance(socketPath);
	if (existing) {
		return {
			acquired: false,
			socketPath,
			release: async () => {},
		};
	}

	const dir = dirname(socketPath);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		chmodSync(dir, 0o700);
	} catch {
		// Best-effort permission hardening.
	}
	try {
		if (existsSync(socketPath)) {
			unlinkSync(socketPath);
		}
	} catch {
		// Ignore stale socket cleanup error before bind.
	}

	const server: Server = createServer((conn) => {
		conn.on("data", (chunk) => {
			if (chunk.toString("utf8").includes("activate")) {
				onActivate?.();
			}
		});
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.off("error", reject);
			try {
				chmodSync(socketPath, 0o600);
			} catch {
				// Best-effort permission hardening.
			}
			resolve();
		});
	});

	let released = false;
	return {
		acquired: true,
		socketPath,
		release: async () => {
			if (released) return;
			released = true;
			await new Promise<void>((resolve) => {
				server.close(() => resolve());
			});
			try {
				if (existsSync(socketPath)) {
					unlinkSync(socketPath);
				}
			} catch {
				// Ignore unlink error on shutdown.
			}
		},
	};
}
