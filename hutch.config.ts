// @hutch cli=0.31.0 cottontail=0.7.3
/**
 * @file hutch.config.ts
 * @description Hutch task runner and Electrobun toolchain configuration for Prune.
 * @architecture Defines lifecycle scripts (`start`, `dev`, `dev:hmr`, `hmr`, `build`, `build:canary`) that coordinate Vite frontend builds with Electrobun 2.0.8 packaging.
 * @agent_note Preserve the leading `// @hutch` pragma comment; it is used by the Hutch CLI.
 */

/** Hutch project scripts and pinned Electrobun version. */
export default {
	scripts: {
		install: ["hutch", "install", "--frozen-lockfile"],
		start:
			"hutch electrobun prepare && hutch pm exec -- vite build && hutch electrobun dev",
		dev: "hutch electrobun prepare && hutch pm exec -- vite build && hutch electrobun dev --watch",
		"dev:hmr": [
			"hutch",
			"pm",
			"exec",
			"--",
			"concurrently",
			"hutch run hmr",
			"hutch run start",
		],
		hmr: "hutch electrobun prepare && hutch pm exec -- vite --port 5173",
		build:
			"hutch electrobun prepare && hutch pm exec -- vite build && hutch electrobun build --env=stable",
		"build:canary":
			"hutch electrobun prepare && hutch pm exec -- vite build && hutch electrobun build --env=canary",
	},
	electrobun: {
		version: "2.0.8",
	},
};
