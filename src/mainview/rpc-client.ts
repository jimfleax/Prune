/**
 * @file rpc-client.ts
 * @description Electrobun webview RPC client, Electroview bridge initializer, and typed event subscription helpers.
 * @architecture Bridges `PruneRPCSchema` webview messages into `rpcEvents` (`createRpcEventEmitter`) for consumption by React stores and hooks.
 * @agent_note Safe to import in headless/test environments without `window`; `initElectroview` is a no-op when `window` or `ElectroviewCtor` is absent.
 */
import { defineElectrobunRPC } from "electrobun/rpc";
import type { Electroview } from "electrobun/view";
import type { PruneRPCSchema } from "#shared/rpc.ts";
import type { OneTapOptimizeReport } from "#shared/schemas/overview.ts";
import type { StorageTreeDeltaEvent } from "#shared/schemas/storage.ts";
import type { JobRecord } from "#shared/schemas/system.ts";
import type { TelemetrySnapshot } from "#shared/schemas/telemetry.ts";
import { createRpcEventEmitter, type RpcEventListener } from "./rpc-emitter";

type WebviewMessages = PruneRPCSchema["webview"]["messages"];

export const rpcEvents = createRpcEventEmitter<WebviewMessages>();

export const rpc = defineElectrobunRPC<PruneRPCSchema, "webview">("webview", {
	maxRequestTime: 60_000,
	handlers: {
		requests: {},
		messages: {
			jobUpdated: (job) => rpcEvents.emit("jobUpdated", job),
			jobLogBatch: (batch) => rpcEvents.emit("jobLogBatch", batch),
			storageTreeDelta: (delta) => rpcEvents.emit("storageTreeDelta", delta),
			telemetryTick: (snapshot) => rpcEvents.emit("telemetryTick", snapshot),
			privilegeStateChanged: (status) =>
				rpcEvents.emit("privilegeStateChanged", status),
			trashUpdated: (payload) => rpcEvents.emit("trashUpdated", payload),
			oneTapProgress: (report) => rpcEvents.emit("oneTapProgress", report),
			windowMaximizedChanged: (payload) =>
				rpcEvents.emit("windowMaximizedChanged", payload),
		},
	},
});

let electroviewInstance: Electroview<typeof rpc> | null = null;

/** Returns the active Electroview bridge instance when running in a webview. */
export function getElectroview(): Electroview<typeof rpc> | null {
	return electroviewInstance;
}

/** Lazily instantiates Electroview only when a DOM window and constructor exist. */
export function initElectroview(
	ElectroviewCtor?: typeof Electroview,
): Electroview<typeof rpc> | null {
	if (electroviewInstance) return electroviewInstance;
	if (typeof window === "undefined" || !ElectroviewCtor) return null;
	electroviewInstance = new ElectroviewCtor({ rpc });
	return electroviewInstance;
}

if (typeof window !== "undefined" && "__electrobun" in window) {
	void import("electrobun/view").then(({ Electroview: Ctor }) => {
		initElectroview(Ctor);
	});
}

export function subscribeJobUpdates(
	listener: RpcEventListener<JobRecord>,
): () => void {
	return rpcEvents.on("jobUpdated", listener);
}

export function subscribeStorageDeltas(
	listener: RpcEventListener<StorageTreeDeltaEvent>,
): () => void {
	return rpcEvents.on("storageTreeDelta", listener);
}

export function subscribeTelemetry(
	listener: RpcEventListener<TelemetrySnapshot>,
): () => void {
	return rpcEvents.on("telemetryTick", listener);
}

export function subscribeTrashUpdates(
	listener: RpcEventListener<{ pendingCount: number; totalBytes: number }>,
): () => void {
	return rpcEvents.on("trashUpdated", listener);
}

export function subscribeOneTapProgress(
	listener: RpcEventListener<OneTapOptimizeReport>,
): () => void {
	return rpcEvents.on("oneTapProgress", listener);
}

export function subscribeWindowMaximized(
	listener: RpcEventListener<{ maximized: boolean }>,
): () => void {
	return rpcEvents.on("windowMaximizedChanged", listener);
}
