/**
 * @file types.ts
 * @description Internal TypeScript interfaces for the cleaner domain slice's environment, browser definitions, and preview dependencies.
 * @architecture Domain-local type definitions shared between `service.ts` and `adapters/*`.
 * @agent_note Keep RPC-facing DTOs in `src/shared/schemas/cleaner.ts`; this file is for backend-internal types only.
 */

import type { CommandRunner } from "#bun/platform/exec.ts";
import type { SystemCapabilities } from "#shared/schemas/system.ts";

export interface CleanerEnvironment {
	homeDir: string;
	xdgCacheHome: string;
	xdgDataHome: string;
	procRoot: string;
	coredumpDir: string;
	varCacheRoot?: string;
	nowMs?: () => number;
}

export interface BrowserCacheDefinition {
	id: string;
	name: string;
	processNames: string[];
	cgroupTokens: string[];
	cacheDirs: string[];
	singletonLocks: string[];
	firefoxProfileRoots: string[];
}

export interface CleanerPreviewDeps {
	env: CleanerEnvironment;
	runner: CommandRunner;
	capabilities: SystemCapabilities;
	activeTrashBytes: number;
	activeTrashCount: number;
	activeTrashIds: string[];
	signal?: AbortSignal;
	onProgress?: (message: string) => void;
}
