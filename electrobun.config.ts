/**
 * @file electrobun.config.ts
 * @description Electrobun desktop application build and runtime configuration for Prune.
 * @architecture Configures the Bun main process entrypoint (`src/bun/index.ts`), copies Vite's `dist/` output into `views/mainview/`, and sets Linux packaging metadata without bundling CEF.
 * @agent_note Keep `watchIgnore: ["dist/**"]` intact so Electrobun dev watch mode does not conflict with Vite HMR rebuilds.
 */
import type { ElectrobunConfig } from "electrobun";

/** Electrobun application, build, and runtime configuration. */
export default {
	app: {
		name: "Prune",
		identifier: "dev.prune.linux",
		version: "0.1.0",
	},
	build: {
		mainProcess: "bun",
		bun: {
			entrypoint: "src/bun/index.ts",
		},
		// Vite builds to dist/, we copy from there
		copy: {
			"dist/index.html": "views/mainview/index.html",
			"dist/assets": "views/mainview/assets",
			"dist/favicon.ico": "views/mainview/favicon.ico",
			"dist/manifest.webmanifest": "views/mainview/manifest.webmanifest",
			"dist/icons": "views/mainview/icons",
		},
		// Ignore Vite output in watch mode — HMR handles view rebuilds separately
		watchIgnore: ["dist/**"],
		mac: {
			bundleCEF: false,
		},
		linux: {
			bundleCEF: false,
			icon: "ops/packaging/linux/hicolor/512x512/apps/prune.png",
		},
		win: {
			bundleCEF: false,
		},
	},
	runtime: {
		exitOnLastWindowClosed: false,
	},
} satisfies ElectrobunConfig;
