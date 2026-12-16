import { chmodSync, existsSync, mkdirSync, unlinkSync } from "node:fs";
import { createConnection, createServer, type Server } from "node:net";
import { dirname, join } from "node:path";
import { resolvePruneDataDir } from "./db";

export function resolveInstanceSocketPath(): string {
	const runtimeDir = process.env.XDG_RUNTIME_DIR?.trim();
	const base =
		runtimeDir && runtimeDir.length > 0
			? join(runtimeDir, "prune")
			: resolvePruneDataDir();
	return join(base, "instance.sock");
}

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
