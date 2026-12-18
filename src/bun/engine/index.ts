/**
 * @file index.ts
 * @description Public barrel exporting core engine classes, types, and helpers for backend domain slices.
 * @architecture Architectural boundary enforced by `bun run boundaries`: domains may only import `#bun/engine/index.ts`, never private engine modules.
 * @agent_note Only re-export stable engine APIs here; never import `src/bun/domains/` from `src/bun/engine/`.
 */

export { PruneDatabase, resolvePruneDataDir } from "./db";
export { EngineEventBus, type EventBusSink } from "./event-bus";
export { acquireInstanceLock } from "./instance-lock";
export {
	isJobCancelled,
	type JobExecutionContext,
	JobSupervisor,
} from "./jobs";
export {
	createSubprocessTransport,
	type HelperActionMap,
	type HelperInstallerExecutor,
	type HelperProcessHandle,
	type HelperTransport,
	type JobPrivilegeSession,
	PrivilegeSessionManager,
} from "./privilege-session";
export { TrashService } from "./trash";
