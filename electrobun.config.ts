import type { ElectrobunConfig } from "electrobun";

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
