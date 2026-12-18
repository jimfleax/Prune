/**
 * @file rpc.ts
 * @description Defines `PruneRPCSchema`, the typed bidirectional Electrobun RPC contract between main and webview.
 * @architecture Central boundary contract in `src/shared/` consumed by `src/bun/index.ts` and `src/mainview/rpc-client.ts`.
 * @agent_note Every request and webview message added here must have a matching handler in `src/bun/` and caller in `src/mainview/`.
 */

import type { RPCSchema } from "electrobun/rpc";
import type { RpcResult } from "./errors";
import type { CleanupPreviewResult, CleanupTargetId } from "./schemas/cleaner";
import type { FirmwareAndDriverReport } from "./schemas/firmware";
import type { OneTapOptimizeReport, OverviewSummary } from "./schemas/overview";
import type {
	BtrfsSubvolumeEntry,
	StorageInsights,
	StorageTreeDeltaEvent,
} from "./schemas/storage";
import type {
	ActionHistoryDto,
	DatabaseMaintenanceStats,
	DiagnosticsExportResult,
	HelperAssetDigest,
	HelperInstallResult,
	JobLogBatchEvent,
	JobLogEntry,
	JobRecord,
	JobSubmitResult,
	PackageManagerId,
	PrivilegeStatusDto,
	SettingsDto,
	SystemCapabilities,
	TrashItemDto,
} from "./schemas/system";
import type { TelemetrySnapshot } from "./schemas/telemetry";
import type { UpdateSummary } from "./schemas/updates";

/** Typed Electrobun RPC schema defining bun-side requests and webview-side push messages. */
export type PruneRPCSchema = {
	bun: RPCSchema<{
		requests: {
			getSystemCapabilities: {
				params: { refresh?: boolean } | undefined;
				response: RpcResult<SystemCapabilities>;
			};
			getNetworkStatus: {
				params: undefined;
				response: RpcResult<{ online: boolean; checkedAt: number }>;
			};
			getSettings: {
				params: undefined;
				response: RpcResult<SettingsDto>;
			};
			updateSettings: {
				params: Partial<SettingsDto>;
				response: RpcResult<SettingsDto>;
			};
			listJobs: {
				params: { limit?: number } | undefined;
				response: RpcResult<JobRecord[]>;
			};
			getJob: {
				params: { jobId: string };
				response: RpcResult<JobRecord | null>;
			};
			getJobLogs: {
				params: { jobId: string; afterSeq?: number };
				response: RpcResult<JobLogEntry[]>;
			};
			cancelJob: {
				params: { jobId: string };
				response: RpcResult<JobRecord>;
			};
			listTrashItems: {
				params: { includeResolved?: boolean } | undefined;
				response: RpcResult<TrashItemDto[]>;
			};
			getActionHistory: {
				params: { limit?: number } | undefined;
				response: RpcResult<ActionHistoryDto[]>;
			};
			getCachedOverview: {
				params: undefined;
				response: RpcResult<OverviewSummary | null>;
			};
			getLatestOneTapReport: {
				params: undefined;
				response: RpcResult<OneTapOptimizeReport | null>;
			};
			getLatestStorageInsights: {
				params: { rootPath: string };
				response: RpcResult<StorageInsights | null>;
			};
			inspectBtrfsSubvolumes: {
				params: { mountPath?: string } | undefined;
				response: RpcResult<BtrfsSubvolumeEntry[]>;
			};
			revealInFileManager: {
				params: { path: string };
				response: RpcResult<{ revealed: boolean; path: string }>;
			};
			getCleanupPreview: {
				params: undefined;
				response: RpcResult<CleanupPreviewResult>;
			};
			getTelemetryHistory: {
				params: { window: "5m" | "1h" | "24h" | "7d" | "30d" };
				response: RpcResult<TelemetrySnapshot[]>;
			};
			setTelemetryCadence: {
				params: { cadence: "active" | "background" | "hidden" };
				response: RpcResult<{ cadence: "active" | "background" | "hidden" }>;
			};
			getDatabaseMaintenanceStats: {
				params: undefined;
				response: RpcResult<DatabaseMaintenanceStats>;
			};
			compactDatabase: {
				params: undefined;
				response: RpcResult<DatabaseMaintenanceStats>;
			};
			exportDiagnostics: {
				params: undefined;
				response: RpcResult<DiagnosticsExportResult>;
			};
			getUpdatesSummary: {
				params: undefined;
				response: RpcResult<UpdateSummary | null>;
			};
			getFirmwareReport: {
				params: undefined;
				response: RpcResult<FirmwareAndDriverReport | null>;
			};
			privilegeStatus: {
				params: undefined;
				response: RpcResult<PrivilegeStatusDto>;
			};
			getHelperInstallPlan: {
				params: undefined;
				response: RpcResult<{
					argv: string[];
					assets: HelperAssetDigest[];
				}>;
			};
			installPrivilegedHelper: {
				params: undefined;
				response: RpcResult<HelperInstallResult>;
			};
			lockPrivilegeSession: {
				params: undefined;
				response: RpcResult<PrivilegeStatusDto>;
			};
			startSmartScan: {
				params: undefined;
				response: RpcResult<JobSubmitResult>;
			};
			startOneTapOptimize: {
				params: undefined;
				response: RpcResult<JobSubmitResult>;
			};
			startStorageScan: {
				params: {
					rootPath: string;
					basis?: "allocated" | "apparent";
					allowManualFuse?: boolean;
				};
				response: RpcResult<JobSubmitResult>;
			};
			stageStoragePaths: {
				params: { paths: string[]; confirmLargeCrossFs?: boolean };
				response: RpcResult<JobSubmitResult>;
			};
			startCleanupPreview: {
				params: undefined;
				response: RpcResult<JobSubmitResult>;
			};
			startCleanupApply: {
				params: {
					targetIds: CleanupTargetId[];
					expectedHash?: string;
					confirmHighFriction?: boolean;
					confirmLargeCrossFs?: boolean;
				};
				response: RpcResult<JobSubmitResult>;
			};
			startUpdateCheck: {
				params: { refresh?: boolean } | undefined;
				response: RpcResult<JobSubmitResult>;
			};
			startUpdateApply: {
				params: {
					source: PackageManagerId;
					createSnapshot?: boolean;
					allowWithoutSnapshot?: boolean;
					allowBattery?: boolean;
					expectedCount?: number;
					previewDigest?: string;
					appIds?: string[];
				};
				response: RpcResult<JobSubmitResult>;
			};
			startFirmwareCheck: {
				params: { refreshLvfs?: boolean } | undefined;
				response: RpcResult<JobSubmitResult>;
			};
			startFirmwareApply: {
				params: {
					deviceIds: string[];
					expectedVersions?: Record<string, string>;
					previewDigest?: string;
				};
				response: RpcResult<JobSubmitResult>;
			};
			restoreTrashItems: {
				params: { ids: string[] };
				response: RpcResult<JobSubmitResult>;
			};
			purgeTrashItems: {
				params: { ids: string[] };
				response: RpcResult<JobSubmitResult>;
			};
			getAppVersion: {
				params: undefined;
				response: RpcResult<{ version: string }>;
			};
			windowMinimize: {
				params: undefined;
				response: RpcResult<{ ok: true }>;
			};
			windowToggleMaximize: {
				params: undefined;
				response: RpcResult<{ maximized: boolean }>;
			};
			windowIsMaximized: {
				params: undefined;
				response: RpcResult<{ maximized: boolean }>;
			};
			windowClose: {
				params: undefined;
				response: RpcResult<{ ok: true }>;
			};
		};
		messages: Record<never, unknown>;
	}>;
	webview: RPCSchema<{
		requests: Record<never, unknown>;
		messages: {
			jobUpdated: JobRecord;
			jobLogBatch: JobLogBatchEvent;
			storageTreeDelta: StorageTreeDeltaEvent;
			telemetryTick: TelemetrySnapshot;
			privilegeStateChanged: PrivilegeStatusDto;
			trashUpdated: { pendingCount: number; totalBytes: number };
			oneTapProgress: OneTapOptimizeReport;
			windowMaximizedChanged: { maximized: boolean };
		};
	}>;
};

/** Typed RPC request handler subset for backend slices and runtime composition. */
export type PruneRequestHandlers<
	K extends
		keyof PruneRPCSchema["bun"]["requests"] = keyof PruneRPCSchema["bun"]["requests"],
> = {
	[M in K]: (
		...args: undefined extends PruneRPCSchema["bun"]["requests"][M]["params"]
			? [params?: PruneRPCSchema["bun"]["requests"][M]["params"]]
			: [params: PruneRPCSchema["bun"]["requests"][M]["params"]]
	) => Promise<PruneRPCSchema["bun"]["requests"][M]["response"]>;
};
