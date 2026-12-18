/**
 * @file shell-store.ts
 * @description Framework-agnostic state store managing navigation, system capabilities, privilege status, jobs, logs, and alerts.
 * @architecture Subscribes to `RpcEventEmitter` events and calls `ShellRpcClient` requests; consumed by React via `AppContext.tsx`.
 * @agent_note Keep this module free of React imports so it remains unit-testable in `shell-store.test.ts`; cap jobs/logs/alerts to bounded limits.
 */

import type { PruneErrorCode, PruneErrorShape } from "#shared/errors.ts";
import type { PruneRequestHandlers, PruneRPCSchema } from "#shared/rpc.ts";
import type {
	HelperAssetDigest,
	InspectorMetadata,
	JobLogEntry,
	JobRecord,
	PrivilegeStatusDto,
	SettingsDto,
	SystemCapabilities,
} from "#shared/schemas/system.ts";
import { rpcEvents as defaultEmitter, rpc as defaultRpc } from "../rpc-client";
import type { RpcEventEmitter } from "../rpc-emitter";
import {
	formatCancelMode,
	formatDomainLabel,
	formatErrorTitle,
	formatJobKind,
	formatJobLane,
	formatJobStatus,
} from "./format";

export type NavTabId =
	| "overview"
	| "storage"
	| "cleaner"
	| "telemetry"
	| "updates"
	| "firmware-drivers"
	| "trash-history"
	| "settings";

export interface InspectorTarget {
	title: string;
	subtitle?: string;
	riskBadge?: string;
	inspector: InspectorMetadata;
}

export interface ShellAlert {
	id: string;
	tone: "warn" | "danger" | "info" | "ok";
	title: string;
	message: string;
	actionLabel?: string;
	onAction?: () => void;
}

const MAX_SHELL_JOBS = 50;
const MAX_JOB_LOG_LINES = 200;
const MAX_JOB_LOG_KEYS = 20;
const MAX_SHELL_ALERTS = 4;
const MAX_REPORTED_FAILED_JOBS = 100;

export interface ShellState {
	activeTab: NavTabId;
	capabilities: SystemCapabilities | null;
	settings: SettingsDto | null;
	privilegeStatus: PrivilegeStatusDto | null;
	networkOnline: boolean;
	jobs: JobRecord[];
	jobLogsById: Record<string, JobLogEntry[]>;
	trashSummary: { pendingCount: number; totalBytes: number };
	alerts: ShellAlert[];
	inspectorOpen: boolean;
	inspectorTarget: InspectorTarget | null;
	jobDrawerOpen: boolean;
	paletteOpen: boolean;
	helperSetupOpen: boolean;
	helperPlan: { argv: string[]; assets: HelperAssetDigest[] } | null;
	installingHelper: boolean;
	isMaximized: boolean;
}

type ShellRpcMethod =
	| "getSystemCapabilities"
	| "getNetworkStatus"
	| "getSettings"
	| "updateSettings"
	| "privilegeStatus"
	| "listJobs"
	| "listTrashItems"
	| "getJobLogs"
	| "getHelperInstallPlan"
	| "installPrivilegedHelper"
	| "lockPrivilegeSession"
	| "startSmartScan"
	| "cancelJob"
	| "windowIsMaximized";

export interface ShellRpcClient {
	request: Pick<PruneRequestHandlers, ShellRpcMethod>;
}

type ShellEventEmitter = Pick<
	RpcEventEmitter<PruneRPCSchema["webview"]["messages"]>,
	"on"
>;

export interface ShellStoreOptions {
	rpc?: ShellRpcClient;
	emitter?: ShellEventEmitter;
	maxJobs?: number;
	maxJobLogLines?: number;
	maxJobLogKeys?: number;
	maxAlerts?: number;
}

export interface ShellStore {
	subscribe: (listener: () => void) => () => void;
	getSnapshot: () => ShellState;
	bootstrap: () => Promise<void>;
	dispose: () => void;
	navigate: (tab: NavTabId) => void;
	inspectTarget: (target: InspectorTarget, openDrawer?: boolean) => void;
	selectJobForInspector: (job: JobRecord) => void;
	toggleInspector: () => void;
	setInspectorOpen: (open: boolean) => void;
	toggleJobDrawer: () => void;
	setJobDrawerOpen: (open: boolean) => void;
	togglePalette: () => void;
	setPaletteOpen: (open: boolean) => void;
	setHelperSetupOpen: (open: boolean) => void;
	openHelperSetup: () => void;
	installPrivilegedHelper: () => Promise<void>;
	refreshCapabilities: () => Promise<void>;
	syncPrivilege: () => Promise<void>;
	lockPrivilege: () => Promise<void>;
	updateSettings: (patch: Partial<SettingsDto>) => Promise<void>;
	runSmartScan: () => Promise<void>;
	cancelJob: (jobId: string) => Promise<void>;
	setMaximized: (maximized: boolean) => void;
	pushAlert: (alert: Omit<ShellAlert, "id">) => void;
	dismissAlert: (id: string) => void;
	reportRpcError: (error: PruneErrorShape, retry?: () => void) => void;
}

function describePolkitHint(): string {
	return "No desktop password prompt (Polkit agent) is running. GNOME and KDE start one automatically; on Hyprland, Sway, or wlroots, start polkit-gnome-authentication-agent-1, hyprpolkitagent, or soteria (on COSMIC, start cosmic-osd), then try again.";
}

/** Returns whether manual privilege locking is permitted for the current lease state. */
/**
 * Determines whether the user can manually lock the active privilege session.
 * @param privilegeStatus - Current privilege session status, or `null` if not yet loaded.
 * @returns `true` when the session is unlocked and not currently commit-guarded.
 */
export function canLockPrivilege(
	privilegeStatus: PrivilegeStatusDto | null,
): boolean {
	return (
		privilegeStatus?.state === "unlocked" &&
		!privilegeStatus.commitGuardedActive &&
		!privilegeStatus.inUse
	);
}

function upsertBoundedJob(
	jobs: JobRecord[],
	job: JobRecord,
	maxJobs: number,
): JobRecord[] {
	const idx = jobs.findIndex((item) => item.id === job.id);
	if (idx === -1) {
		return [job, ...jobs].slice(0, maxJobs);
	}
	const next = [...jobs];
	next[idx] = job;
	return next;
}

function createInitialState(): ShellState {
	return {
		activeTab: "overview",
		capabilities: null,
		settings: null,
		privilegeStatus: null,
		networkOnline: true,
		jobs: [],
		jobLogsById: {},
		trashSummary: { pendingCount: 0, totalBytes: 0 },
		alerts: [],
		inspectorOpen: false,
		inspectorTarget: null,
		jobDrawerOpen: false,
		paletteOpen: false,
		helperSetupOpen: false,
		helperPlan: null,
		installingHelper: false,
		isMaximized: false,
	};
}

/** Creates a headless, `useSyncExternalStore`-compatible shell state store. */
/**
 * Creates a reactive shell store instance wired to RPC requests and event streams.
 * @param options - Optional injected RPC client and event emitter for testing.
 * @returns A {@link ShellStore} instance with state subscription and action methods.
 */
export function createShellStore(options: ShellStoreOptions = {}): ShellStore {
	const rpc: ShellRpcClient = options.rpc ?? defaultRpc;
	const emitter: ShellEventEmitter = options.emitter ?? defaultEmitter;
	const maxJobs = Math.max(1, options.maxJobs ?? MAX_SHELL_JOBS);
	const maxJobLogLines = Math.max(
		1,
		options.maxJobLogLines ?? MAX_JOB_LOG_LINES,
	);
	const maxJobLogKeys = Math.max(1, options.maxJobLogKeys ?? MAX_JOB_LOG_KEYS);
	const maxAlerts = Math.max(1, options.maxAlerts ?? MAX_SHELL_ALERTS);

	let state: ShellState = createInitialState();
	let disposed = false;
	let subscribed = false;
	let epoch = 0;
	let networkStatusSettled = false;

	const listeners = new Set<() => void>();
	const unsubscribers: Array<() => void> = [];
	const logLru = new Map<string, JobLogEntry[]>();
	const reportedFailedJobIds = new Set<string>();

	const emitChange = () => {
		for (const listener of [...listeners]) {
			listener();
		}
	};

	const setState = (patch: Partial<ShellState>) => {
		if (disposed) return;
		state = { ...state, ...patch };
		emitChange();
	};

	const markFailedJobReported = (jobId: string) => {
		if (reportedFailedJobIds.has(jobId)) return;
		reportedFailedJobIds.add(jobId);
		if (reportedFailedJobIds.size > MAX_REPORTED_FAILED_JOBS) {
			const oldest = reportedFailedJobIds.values().next().value;
			if (oldest !== undefined) {
				reportedFailedJobIds.delete(oldest);
			}
		}
	};

	const upsertJobLogs = (
		jobId: string,
		entries: JobLogEntry[],
		replace: boolean,
	) => {
		if (disposed) return;
		const existing = replace ? [] : (logLru.get(jobId) ?? []);
		const bounded = [...existing, ...entries].slice(-maxJobLogLines);
		logLru.delete(jobId);
		logLru.set(jobId, bounded);
		while (logLru.size > maxJobLogKeys) {
			const oldestKey = logLru.keys().next().value;
			if (oldestKey === undefined) break;
			logLru.delete(oldestKey);
		}
		setState({ jobLogsById: Object.fromEntries(logLru) });
	};

	const pushAlert = (alert: Omit<ShellAlert, "id">) => {
		if (disposed) return;
		const id = `alt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
		setState({
			alerts: [{ ...alert, id }, ...state.alerts.slice(0, maxAlerts - 1)],
		});
	};

	const dismissAlert = (id: string) => {
		setState({ alerts: state.alerts.filter((alert) => alert.id !== id) });
	};

	const refreshCapabilities = async () => {
		const res = await rpc.request.getSystemCapabilities({ refresh: true });
		if (disposed) return;
		if (res.ok) {
			setState({
				capabilities: res.data,
				...(res.data.networkOnline !== undefined
					? { networkOnline: res.data.networkOnline }
					: {}),
			});
			return;
		}
		pushAlert({
			tone: "danger",
			title: formatErrorTitle(res.error.code),
			message: res.error.message,
		});
	};

	const openHelperSetup = () => {
		setState({ helperSetupOpen: true });
		void rpc.request.getHelperInstallPlan().then((res) => {
			if (!disposed && res.ok) {
				setState({ helperPlan: res.data });
			}
		});
	};

	const reportRpcError = (error: PruneErrorShape, retry?: () => void) => {
		if (error.code === "AgentMissing") {
			pushAlert({
				tone: "warn",
				title: "Password Prompt Unavailable",
				message: `${error.message}. ${describePolkitHint()}`,
				actionLabel: "Check Again & Retry",
				onAction: () => {
					void refreshCapabilities().then(() => retry?.());
				},
			});
			return;
		}
		if (error.code === "PolkitDenied") {
			pushAlert({
				tone: "info",
				title: "Authorization Cancelled",
				message:
					"Password prompt was cancelled. No files or packages were changed.",
				actionLabel: retry ? "Try Again" : undefined,
				onAction: retry,
			});
			return;
		}
		if (error.code === "HelperNotInstalled") {
			const immutable = Boolean(state.capabilities?.isImmutableOs);
			pushAlert({
				tone: "warn",
				title: "Admin Helper Setup Needed",
				message: error.message,
				actionLabel: immutable ? "Check Again" : "Set Up Helper",
				onAction: immutable
					? () => void refreshCapabilities()
					: openHelperSetup,
			});
			return;
		}
		pushAlert({
			tone:
				error.code === "CommitGuarded" || error.code === "LockBusy"
					? "warn"
					: "danger",
			title: formatErrorTitle(error.code),
			message: error.message,
			actionLabel: retry ? "Try Again" : undefined,
			onAction: retry,
		});
	};

	const handleJobUpdated = (job: JobRecord) => {
		const nextJobs = upsertBoundedJob(state.jobs, job, maxJobs);
		const autoOpenDrawer =
			job.lane === "mutation" && job.status === "running"
				? true
				: state.jobDrawerOpen;
		setState({
			jobs: nextJobs,
			jobDrawerOpen: autoOpenDrawer,
		});

		if (
			job.status === "failed" &&
			!reportedFailedJobIds.has(job.id) &&
			(job.errorCode || job.errorMessage)
		) {
			markFailedJobReported(job.id);
			const code =
				(job.errorCode as PruneErrorCode | undefined) ?? "CommandFailed";
			reportRpcError({
				code,
				message: job.errorMessage ?? formatErrorTitle(code),
			});
		}
	};

	const attachSubscriptions = () => {
		if (subscribed || disposed) return;
		subscribed = true;
		unsubscribers.push(
			emitter.on("jobUpdated", handleJobUpdated),
			emitter.on("jobLogBatch", (batch) => {
				upsertJobLogs(batch.jobId, batch.entries, false);
			}),
			emitter.on("privilegeStateChanged", (privilegeStatus) => {
				setState({ privilegeStatus });
			}),
			emitter.on("trashUpdated", (trashSummary) => {
				setState({ trashSummary });
			}),
			emitter.on("windowMaximizedChanged", ({ maximized }) => {
				setState({ isMaximized: maximized });
			}),
		);
	};

	const bootstrap = async () => {
		disposed = false;
		const runEpoch = ++epoch;
		attachSubscriptions();
		await Promise.all([
			rpc.request.getSystemCapabilities().then((res) => {
				if (disposed || runEpoch !== epoch || !res.ok) return;
				setState({
					capabilities: res.data,
					...(!networkStatusSettled && res.data.networkOnline !== undefined
						? { networkOnline: res.data.networkOnline }
						: {}),
				});
			}),
			rpc.request.getNetworkStatus().then((res) => {
				if (disposed || runEpoch !== epoch || !res.ok) return;
				networkStatusSettled = true;
				setState({ networkOnline: res.data.online });
			}),
			rpc.request.getSettings().then((res) => {
				if (!disposed && runEpoch === epoch && res.ok) {
					setState({ settings: res.data });
				}
			}),
			rpc.request.privilegeStatus().then((res) => {
				if (!disposed && runEpoch === epoch && res.ok) {
					setState({ privilegeStatus: res.data });
				}
			}),
			rpc.request.listJobs({ limit: 30 }).then((res) => {
				if (disposed || runEpoch !== epoch || !res.ok) return;
				for (const job of res.data) {
					if (job.status === "failed") {
						markFailedJobReported(job.id);
					}
				}
				setState({ jobs: res.data.slice(0, maxJobs) });
			}),
			rpc.request.listTrashItems({ includeResolved: false }).then((res) => {
				if (disposed || runEpoch !== epoch || !res.ok) return;
				setState({
					trashSummary: {
						pendingCount: res.data.length,
						totalBytes: res.data.reduce((sum, item) => sum + item.sizeBytes, 0),
					},
				});
			}),
			rpc.request.windowIsMaximized().then((res) => {
				if (!disposed && runEpoch === epoch && res.ok) {
					setState({ isMaximized: res.data.maximized });
				}
			}),
		]);
	};

	const dispose = () => {
		if (disposed) return;
		disposed = true;
		subscribed = false;
		epoch += 1;
		while (unsubscribers.length > 0) {
			unsubscribers.pop()?.();
		}
	};

	const inspectTarget = (target: InspectorTarget, openDrawer = true) => {
		setState({
			inspectorTarget: target,
			...(openDrawer ? { inspectorOpen: true } : {}),
		});
		const jobId = target.inspector.jobId;
		if (!jobId) return;
		void rpc.request.getJobLogs({ jobId }).then((res) => {
			if (!disposed && res.ok) {
				upsertJobLogs(jobId, res.data, true);
			}
		});
	};

	const selectJobForInspector = (job: JobRecord) => {
		inspectTarget(
			{
				title: `${formatDomainLabel(job.domain)}: ${formatJobKind(job.kind)}`,
				subtitle: `Type: ${formatJobLane(job.lane)}, Status: ${formatJobStatus(job.status)}`,
				riskBadge: formatCancelMode(job.cancelMode),
				inspector: {
					argv: job.argvPreview,
					timestamp: job.createdAt,
					jobId: job.id,
					notes: job.errorMessage,
				},
			},
			true,
		);
	};

	const installPrivilegedHelper = async () => {
		setState({ installingHelper: true });
		try {
			const res = await rpc.request.installPrivilegedHelper();
			if (disposed) return;
			if (res.ok) {
				setState({
					capabilities: res.data.capabilities,
					privilegeStatus: res.data.privilegeStatus,
					helperSetupOpen: false,
				});
				pushAlert({
					tone: "ok",
					title: "Admin Access Ready",
					message: `Installed ${res.data.updatedFiles.length} system file(s) and permission policy. Admin maintenance tasks are now enabled—no restart needed.`,
				});
			} else {
				reportRpcError(res.error, () => {
					void installPrivilegedHelper();
				});
			}
		} finally {
			if (!disposed) {
				setState({ installingHelper: false });
			}
		}
	};

	return {
		subscribe(listener) {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		getSnapshot: () => state,
		bootstrap,
		dispose,
		navigate: (activeTab) => setState({ activeTab }),
		inspectTarget,
		selectJobForInspector,
		toggleInspector: () => setState({ inspectorOpen: !state.inspectorOpen }),
		setInspectorOpen: (inspectorOpen) => setState({ inspectorOpen }),
		toggleJobDrawer: () => setState({ jobDrawerOpen: !state.jobDrawerOpen }),
		setJobDrawerOpen: (jobDrawerOpen) => setState({ jobDrawerOpen }),
		togglePalette: () => setState({ paletteOpen: !state.paletteOpen }),
		setPaletteOpen: (paletteOpen) => setState({ paletteOpen }),
		setHelperSetupOpen: (helperSetupOpen) => setState({ helperSetupOpen }),
		openHelperSetup,
		installPrivilegedHelper,
		refreshCapabilities,
		async syncPrivilege() {
			const res = await rpc.request.privilegeStatus();
			if (!disposed && res.ok) {
				setState({ privilegeStatus: res.data });
			}
		},
		async lockPrivilege() {
			const res = await rpc.request.lockPrivilegeSession();
			if (disposed) return;
			if (res.ok) {
				setState({ privilegeStatus: res.data });
			} else {
				reportRpcError(res.error);
			}
		},
		async updateSettings(patch) {
			const res = await rpc.request.updateSettings(patch);
			if (disposed) return;
			if (res.ok) {
				setState({ settings: res.data });
			} else {
				reportRpcError(res.error);
			}
		},
		async runSmartScan() {
			const res = await rpc.request.startSmartScan();
			if (!disposed && !res.ok) {
				reportRpcError(res.error);
			}
		},
		async cancelJob(jobId) {
			const res = await rpc.request.cancelJob({ jobId });
			if (!disposed && !res.ok) {
				reportRpcError(res.error);
			}
		},
		setMaximized: (isMaximized) => setState({ isMaximized }),
		pushAlert,
		dismissAlert,
		reportRpcError,
	};
}
