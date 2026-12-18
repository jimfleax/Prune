/**
 * @file index.ts
 * @description Electrobun main-process entrypoint wiring single-instance lock, `BackendRuntime`, `BrowserWindow`, system tray, and RPC handlers.
 * @architecture Top-level composition root in `src/bun/` connecting `PruneRPCSchema` to `BackendRuntime` and `createFullExitHandler`.
 * @agent_note Uses `electrobun/main` APIs only; never import `electrobun/view` or `src/mainview/` here.
 */

import { BrowserView, BrowserWindow, Tray, Updater } from "electrobun/main";
import type { EventBusSink } from "#bun/engine/index.ts";
import { acquireInstanceLock } from "#bun/engine/index.ts";
import { createFullExitHandler } from "#bun/full-exit.ts";
import { log } from "#bun/platform/logger.ts";
import { BackendRuntime } from "#bun/runtime.ts";
import { ok } from "#shared/errors.ts";
import type { PruneRPCSchema } from "#shared/rpc.ts";

const DEV_SERVER_URL = "http://localhost:5173";

async function getMainViewUrl(prefs?: {
	theme: string;
	density: string;
	reducedMotion: string;
}): Promise<string> {
	const hash = prefs
		? `#${new URLSearchParams({
				theme: prefs.theme,
				density: prefs.density,
				reducedMotion: prefs.reducedMotion,
			}).toString()}`
		: "";
	if ((await Updater.localInfo.channel()) === "dev") {
		try {
			await fetch(DEV_SERVER_URL, { method: "HEAD" });
			log("main", "info", `HMR enabled: ${DEV_SERVER_URL}`);
			return `${DEV_SERVER_URL}${hash}`;
		} catch {
			// Dev server not active; fall back to packaged views:// entrypoint.
		}
	}
	log("main", "info", `Loading bundled UI views://mainview/index.html${hash}`);
	return `views://mainview/index.html${hash}`;
}

let activeWindow: BrowserWindow | null = null;
let openWindowFactory: (() => Promise<void>) | null = null;
const instanceLock = await acquireInstanceLock(() => {
	if (openWindowFactory) {
		void openWindowFactory();
	} else {
		activeWindow?.activate();
	}
});
if (!instanceLock.acquired) {
	log("main", "info", "Another Prune instance is already running; exiting.");
	process.exit(0);
}

let activeTray: Tray | null = null;
let quitRequested = false;

const runtime = await BackendRuntime.create({
	onSettingsUpdated: () => syncTray(),
	onCommitGuardChanged: () => syncTray(),
});

const rpc = BrowserView.defineRPC<PruneRPCSchema>({
	maxRequestTime: 60_000,
	handlers: {
		requests: {
			...runtime.rpcHandlers,
			getAppVersion: async () => {
				try {
					return ok({
						version: (await Updater.localInfo.version()) || "0.1.0",
					});
				} catch {
					return ok({ version: "0.1.0" });
				}
			},
			windowMinimize: async () => {
				activeWindow?.minimize();
				return ok({ ok: true as const });
			},
			windowToggleMaximize: async () => {
				if (!activeWindow) return ok({ maximized: false });
				const next = !activeWindow.isMaximized();
				if (next) activeWindow.maximize();
				else activeWindow.unmaximize();
				rpc.sendProxy.windowMaximizedChanged({ maximized: next });
				return ok({ maximized: next });
			},
			windowIsMaximized: async () =>
				ok({ maximized: Boolean(activeWindow?.isMaximized()) }),
			windowClose: async () => {
				activeWindow?.close();
				return ok({ ok: true as const });
			},
		},
	},
});

function createBusSink(): EventBusSink {
	return {
		jobUpdated: (job) => rpc.sendProxy.jobUpdated(job),
		jobLogBatch: (batch) => rpc.sendProxy.jobLogBatch(batch),
		storageTreeDelta: (delta) => rpc.sendProxy.storageTreeDelta(delta),
		telemetryTick: (snapshot) => rpc.sendProxy.telemetryTick(snapshot),
		privilegeStateChanged: (status) =>
			rpc.sendProxy.privilegeStateChanged(status),
		trashUpdated: (payload) => rpc.sendProxy.trashUpdated(payload),
		oneTapProgress: (report) => rpc.sendProxy.oneTapProgress(report),
	};
}

const performFullExit = createFullExitHandler({
	shutdown: (opts) => runtime.shutdown(opts),
	syncTray,
	removeTray: () => {
		activeTray?.remove();
		activeTray = null;
	},
	releaseLock: () => instanceLock.release(),
	exit: (code) => process.exit(code),
	shouldAbortAfterCommit: () => activeWindow !== null && !quitRequested,
});

function isCommitGuarded(): boolean {
	return (
		runtime.isDeferredShutdownActive ||
		runtime.supervisor.hasActiveCommitGuardedJob()
	);
}

function syncTray(): void {
	const shouldShow =
		runtime.db.getSettings().keepInTray || runtime.isDeferredShutdownActive;
	if (!shouldShow) {
		activeTray?.remove();
		activeTray = null;
		return;
	}
	if (!activeTray) {
		activeTray = new Tray({
			title: "Prune",
			image: "views://mainview/icons/icon-32.png",
		});
		activeTray.on("tray-clicked", (ev: unknown) => {
			const action = (ev as { data?: { action?: string } })?.data?.action;
			if (action === "quit") {
				if (isCommitGuarded()) return;
				quitRequested = true;
				if (activeWindow) activeWindow.close();
				else void performFullExit();
				return;
			}
			void ensureMainWindow();
		});
	}
	const isGuarded = isCommitGuarded();
	activeTray.setTitle(
		isGuarded ? "Prune — Commit in progress" : "Prune — Maintenance",
	);
	activeTray.setMenu([
		{ type: "normal", label: "Open Prune", action: "open" },
		{ type: "divider" },
		{
			type: "normal",
			label: isGuarded ? "Quit (commit active)" : "Quit Prune",
			enabled: !isGuarded,
			action: "quit",
		},
	]);
}

async function ensureMainWindow(): Promise<void> {
	if (activeWindow) {
		activeWindow.show();
		activeWindow.activate();
		runtime.onWindowShown();
		return;
	}

	const url = await getMainViewUrl(runtime.db.getSettings());
	runtime.onWindowShown(createBusSink());
	const win = new BrowserWindow({
		title: "Prune — Linux System Maintenance",
		url,
		rpc,
		titleBarStyle: "hiddenInset",
		transparent: true,
		frame: { width: 1280, height: 800, x: 100, y: 100 },
	});
	activeWindow = win;
	let lastMaximized = win.isMaximized();
	win.webview.on("dom-ready", () => {
		log("main", "info", "Webview dom-ready");
		lastMaximized = win.isMaximized();
		rpc.sendProxy.windowMaximizedChanged({ maximized: lastMaximized });
	});

	let enforcingMinSize = false;
	win.on("resize", () => {
		if (activeWindow !== win) return;
		const maximized = win.isMaximized();
		if (maximized !== lastMaximized) {
			lastMaximized = maximized;
			rpc.sendProxy.windowMaximizedChanged({ maximized });
		}
		if (enforcingMinSize) return;
		const frame = win.getFrame();
		if (frame.width < 960 || frame.height < 640) {
			enforcingMinSize = true;
			try {
				win.setSize(Math.max(960, frame.width), Math.max(640, frame.height));
			} finally {
				enforcingMinSize = false;
			}
		}
	});

	win.on("close", () => {
		if (activeWindow === win) activeWindow = null;
		runtime.onWindowHidden();
		if (!quitRequested && runtime.db.getSettings().keepInTray) {
			syncTray();
			return;
		}
		void performFullExit();
	});
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.on(signal, () => {
		quitRequested = true;
		void performFullExit();
	});
}

openWindowFactory = ensureMainWindow;
try {
	syncTray();
	await ensureMainWindow();
	log("main", "info", "Prune engine and all 6 domain slices initialized.");
} catch (startupError) {
	log(
		"main",
		"error",
		`Startup failed: ${startupError instanceof Error ? startupError.message : String(startupError)}`,
	);
	await instanceLock.release();
	process.exit(1);
}
