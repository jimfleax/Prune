/**
 * @file vite.config.ts
 * @description Vite 7 bundler and dev server configuration for Prune's React + Tailwind CSS v4 frontend.
 * @architecture Serves `src/mainview` on port 5173 for HMR and builds production assets to `dist/` for Electrobun to copy into `views/mainview/`.
 * @agent_note `electrobunViteAliases` and `@/` alias resolution must stay aligned with `tsconfig.json` and `electrobun.config.ts`.
 */
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";
import { electrobunViteAliases } from "./.hutch/devkit/api/config/electrobun-vite";

/** Vite configuration for the `src/mainview` webview bundle. */
export default defineConfig({
	plugins: [react(), tailwindcss()],
	resolve: {
		alias: [
			...electrobunViteAliases(resolve(__dirname, ".hutch/devkit")),
			{
				find: /^@\//,
				replacement: `${resolve(__dirname, "src/mainview")}/`,
			},
		],
	},
	root: "src/mainview",
	build: {
		outDir: "../../dist",
		emptyOutDir: true,
	},
	server: {
		port: 5173,
		strictPort: true,
	},
});
