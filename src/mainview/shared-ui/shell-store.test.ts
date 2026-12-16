import { describe, expect, test } from "bun:test";
import { err, ok, type PruneErrorShape } from "#shared/errors.ts";
import type { PruneRPCSchema } from "#shared/rpc.ts";
import type {
	JobLogEntry,
	JobRecord,
	PrivilegeStatusDto,
	SettingsDto,
	SystemCapabilities,
	TrashItemDto,
} from "#shared/schemas/system.ts";
import { createRpcEventEmitter } from "../rpc-emitter";
import { createShellStore, type ShellRpcClient } from "./shell-store";

type WebviewMessages = PruneRPCSchema["webview"]["messages"];

function makeCapabilities(
	overrides: Partial<SystemCapabilities> = {},
): SystemCapabilities {
	return {
		distroId: "fedora",
		distroName: "Fedora Linux 42",
		distroFamily: "fedora",
		packageManagers: ["dnf", "flatpak"],
		snapshotTools: ["snapper"],
		networkOnline: true,
		isImmutableOs: false,
		hasSystemd: true,
		hasPolkitAgent: true,
		hasHelperInstalled: true,
		hasFwupd: true,
		hasPkexec: true,
		hasJournalctl: true,
		hasSensors: true,
		mounts: [],
		excludedMounts: [],
		...overrides,
	};
}

function makeSettings(overrides: Partial<SettingsDto> = {}): SettingsDto {
	return {
		theme: "dark",
		density: "comfortable",
		reducedMotion: "auto",
		privilegeLeaseTimeout: "after-task",
		snapshotsDefaultOn: true,
		trashAutoPurge: "30d",
		keepInTray: false,
		...overrides,
	};
}

function makePrivilege(
	overrides: Partial<PrivilegeStatusDto> = {},
): PrivilegeStatusDto {
	return {
		state: "locked",
		scope: null,
		expiresAt: null,
		remainingMs: null,
		helperInstalled: true,
		helperPath: "/usr/lib/prune/prune-helper",
		polkitAgentDetected: true,
		...overrides,
	};
}

function makeJob(overrides: Partial<JobRecord> = {}): JobRecord {
	return {
		id: "job_1",
		domain: "cleaner",
		kind: "cleanup_apply",
		lane: "mutation",
		status: "queued",
		cancelMode: "immediate",
		progressPct: 0,
		argvPreview: ["prune-helper", "clean"],
		createdAt: 1000,
		...overrides,
	};
}

function makeLog(jobId: string, seq: number): JobLogEntry {
	return {
		id: seq,
		jobId,
		seq,
		stream: "stdout",
		line: `line-${seq}`,
		ts: 1000 + seq,
	};
}

function createFakeRpc(
	overrides: Partial<ShellRpcClient["request"]> = {},
): ShellRpcClient {
	return {
		request: {
			getSystemCapabilities: async () => ok(makeCapabilities()),
			getNetworkStatus: async () => ok({ online: true, checkedAt: 1000 }),
			getSettings: async () => ok(makeSettings()),
			updateSettings: async (patch) => ok(makeSettings(patch)),
			privilegeStatus: async () => ok(makePrivilege()),
			listJobs: async () => ok([]),
			listTrashItems: async () => ok([]),
			getJobLogs: async () => ok([]),
			getHelperInstallPlan: async () =>
				ok({ argv: ["pkexec", "install"], assets: [] }),
			installPrivilegedHelper: async () =>
				ok({
					installed: true,
					updatedFiles: ["/usr/lib/prune/prune-helper"],
					capabilities: makeCapabilities({ hasHelperInstalled: true }),
					privilegeStatus: makePrivilege({ state: "locked" }),
				}),
			lockPrivilegeSession: async () => ok(makePrivilege({ state: "locked" })),
			startSmartScan: async () =>
				ok({ jobId: "job_smart", deduplicated: false }),
			cancelJob: async ({ jobId }) =>
				ok(makeJob({ id: jobId, status: "cancelling" })),
			windowIsMaximized: async () => ok({ maximized: false }),
			...overrides,
		},
	};
}

describe("createShellStore", () => {
	test("exposes useSyncExternalStore contract and hydrates bootstrap state", async () => {
		const emitter = createRpcEventEmitter<WebviewMessages>();
		const trashItems: TrashItemDto[] = [
			{
				id: "t1",
				jobId: "j0",
				originalPath: "/tmp/a",
				stagedPath: "/tmp/trash/a",
				sizeBytes: 1200,
				isDir: false,
				itemCount: 1,
				status: "staged",
				createdAt: 1000,
				expiresAt: 2000,
				resolvedAt: null,
			},
			{
				id: "t2",
				jobId: "j0",
				originalPath: "/tmp/b",
				stagedPath: "/tmp/trash/b",
				sizeBytes: 800,
				isDir: false,
				itemCount: 1,
				status: "staged",
				createdAt: 1000,
				expiresAt: 2000,
				resolvedAt: null,
			},
		];
		const rpc = createFakeRpc({
			listJobs: async () =>
				ok([
					makeJob({
						id: "old_fail",
						status: "failed",
						errorCode: "Timeout",
						errorMessage: "old",
					}),
				]),
			listTrashItems: async () => ok(trashItems),
			windowIsMaximized: async () => ok({ maximized: true }),
			getNetworkStatus: async () => ok({ online: false, checkedAt: 2000 }),
		});

		const store = createShellStore({ rpc, emitter });
		const snapBefore = store.getSnapshot();
		expect(store.getSnapshot()).toBe(snapBefore);

		let notifications = 0;
		const unsub = store.subscribe(() => {
			notifications += 1;
		});

		await store.bootstrap();

		const snap = store.getSnapshot();
		expect(notifications).toBeGreaterThan(0);
		expect(snap.capabilities?.distroId).toBe("fedora");
		expect(snap.settings?.theme).toBe("dark");
		expect(snap.privilegeStatus?.state).toBe("locked");
		expect(snap.networkOnline).toBe(false);
		expect(snap.isMaximized).toBe(true);
		expect(snap.trashSummary).toEqual({ pendingCount: 2, totalBytes: 2000 });
		expect(snap.jobs).toHaveLength(1);
		// Historical failed job on bootstrap must not produce a stale alert.
		expect(snap.alerts).toHaveLength(0);

		unsub();
		store.dispose();
	});

	test("bounds jobs list and deduplicates failed job alert reporting", async () => {
		const emitter = createRpcEventEmitter<WebviewMessages>();
		const rpc = createFakeRpc();
		const store = createShellStore({ rpc, emitter, maxJobs: 3 });

		await store.bootstrap();

		emitter.emit(
			"jobUpdated",
			makeJob({ id: "j1", lane: "scan", status: "running" }),
		);
		expect(store.getSnapshot().jobDrawerOpen).toBe(false);

		emitter.emit(
			"jobUpdated",
			makeJob({ id: "j2", lane: "mutation", status: "running" }),
		);
		expect(store.getSnapshot().jobDrawerOpen).toBe(true);

		emitter.emit(
			"jobUpdated",
			makeJob({
				id: "j2",
				lane: "mutation",
				status: "failed",
				errorCode: "CommandFailed",
				errorMessage: "Permission check failed",
			}),
		);
		// Re-emitting the same failed job must not duplicate alerts.
		emitter.emit(
			"jobUpdated",
			makeJob({
				id: "j2",
				lane: "mutation",
				status: "failed",
				errorCode: "CommandFailed",
				errorMessage: "Permission check failed",
			}),
		);

		expect(store.getSnapshot().alerts).toHaveLength(1);
		expect(store.getSnapshot().alerts[0]?.message).toBe(
			"Permission check failed",
		);

		emitter.emit("jobUpdated", makeJob({ id: "j3", status: "succeeded" }));
		emitter.emit("jobUpdated", makeJob({ id: "j4", status: "succeeded" }));
		expect(store.getSnapshot().jobs.map((j) => j.id)).toEqual([
			"j4",
			"j3",
			"j2",
		]);

		store.dispose();
	});

	test("bounds jobLogsById to 200 lines per job and evicts LRU job keys", async () => {
		const emitter = createRpcEventEmitter<WebviewMessages>();
		const rpc = createFakeRpc();
		const store = createShellStore({
			rpc,
			emitter,
			maxJobLogLines: 200,
			maxJobLogKeys: 2,
		});

		await store.bootstrap();

		const batch250 = Array.from({ length: 250 }, (_, i) =>
			makeLog("j1", i + 1),
		);
		emitter.emit("jobLogBatch", { jobId: "j1", entries: batch250 });

		const j1Logs = store.getSnapshot().jobLogsById.j1;
		expect(j1Logs).toHaveLength(200);
		expect(j1Logs?.[0]?.seq).toBe(51);
		expect(j1Logs?.[199]?.seq).toBe(250);

		emitter.emit("jobLogBatch", { jobId: "j2", entries: [makeLog("j2", 1)] });
		// Touch j1 again so j2 becomes least-recently-used.
		emitter.emit("jobLogBatch", {
			jobId: "j1",
			entries: [makeLog("j1", 251)],
		});
		emitter.emit("jobLogBatch", { jobId: "j3", entries: [makeLog("j3", 1)] });

		const logsById = store.getSnapshot().jobLogsById;
		expect(Object.keys(logsById).sort()).toEqual(["j1", "j3"]);
		expect(logsById.j2).toBeUndefined();
		expect(logsById.j1).toHaveLength(200);
		expect(logsById.j1?.[199]?.seq).toBe(251);

		store.dispose();
	});

	test("maps AgentMissing, PolkitDenied, and HelperNotInstalled with contextual actions", async () => {
		const emitter = createRpcEventEmitter<WebviewMessages>();
		let refreshCalls = 0;
		const rpc = createFakeRpc({
			getSystemCapabilities: async (params) => {
				if (params?.refresh) refreshCalls += 1;
				return ok(makeCapabilities({ isImmutableOs: false }));
			},
		});
		const store = createShellStore({ rpc, emitter });
		await store.bootstrap();

		let retryCalls = 0;
		const agentErr: PruneErrorShape = {
			code: "AgentMissing",
			message: "No polkit agent",
		};
		store.reportRpcError(agentErr, () => {
			retryCalls += 1;
		});
		const agentAlert = store.getSnapshot().alerts[0];
		expect(agentAlert?.tone).toBe("warn");
		expect(agentAlert?.title).toBe("Password Prompt Unavailable");
		expect(agentAlert?.actionLabel).toBe("Check Again & Retry");
		agentAlert?.onAction?.();
		await new Promise((resolve) => setTimeout(resolve, 0));
		expect(refreshCalls).toBe(1);
		expect(retryCalls).toBe(1);

		store.reportRpcError({ code: "PolkitDenied", message: "Dismissed" }, () => {
			retryCalls += 1;
		});
		const deniedAlert = store.getSnapshot().alerts[0];
		expect(deniedAlert?.tone).toBe("info");
		expect(deniedAlert?.title).toBe("Authorization Cancelled");
		expect(deniedAlert?.actionLabel).toBe("Try Again");
		deniedAlert?.onAction?.();
		expect(retryCalls).toBe(2);

		store.reportRpcError({
			code: "HelperNotInstalled",
			message: "Install helper first",
		});
		const helperAlert = store.getSnapshot().alerts[0];
		expect(helperAlert?.tone).toBe("warn");
		expect(helperAlert?.title).toBe("Admin Helper Setup Needed");
		expect(helperAlert?.actionLabel).toBe("Set Up Helper");
		helperAlert?.onAction?.();
		expect(store.getSnapshot().helperSetupOpen).toBe(true);

		store.dispose();
	});

	test("handles immutable HelperNotInstalled, helper install, inspectTarget, and dispose", async () => {
		const emitter = createRpcEventEmitter<WebviewMessages>();
		const rpc = createFakeRpc({
			getSystemCapabilities: async () =>
				ok(
					makeCapabilities({ isImmutableOs: true, hasHelperInstalled: false }),
				),
			getJobLogs: async ({ jobId }) =>
				ok([makeLog(jobId, 1), makeLog(jobId, 2)]),
			installPrivilegedHelper: async () => err("PolkitDenied", "Cancelled"),
		});
		const store = createShellStore({ rpc, emitter });
		await store.bootstrap();

		store.reportRpcError({
			code: "HelperNotInstalled",
			message: "Read-only /usr",
		});
		expect(store.getSnapshot().alerts[0]?.actionLabel).toBe("Check Again");

		store.inspectTarget({
			title: "Task",
			inspector: { timestamp: 123, jobId: "job_9" },
		});
		await Promise.resolve();
		expect(store.getSnapshot().inspectorOpen).toBe(true);
		expect(store.getSnapshot().inspectorTarget?.title).toBe("Task");
		expect(store.getSnapshot().jobLogsById.job_9).toHaveLength(2);

		await store.installPrivilegedHelper();
		expect(store.getSnapshot().installingHelper).toBe(false);
		expect(store.getSnapshot().alerts[0]?.title).toBe(
			"Authorization Cancelled",
		);

		store.dispose();
		expect(emitter.listenerCount()).toBe(0);
	});
});
