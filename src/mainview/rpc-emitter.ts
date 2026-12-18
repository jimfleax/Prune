/**
 * @file rpc-emitter.ts
 * @description Lightweight, snapshot-safe typed publish-subscribe event emitter for webview RPC events.
 * @architecture Core event bus primitive used by `rpc-client.ts` to fan out backend push messages to UI subscribers.
 * @agent_note Zero DOM or Electrobun imports so it can be unit-tested in pure Bun.
 */
export type RpcEventListener<T> = (payload: T) => void;

/** Typed publish-subscribe emitter keyed by event channel name. */
export interface RpcEventEmitter<Events extends Record<string, unknown>> {
	on<K extends keyof Events>(
		event: K,
		listener: RpcEventListener<Events[K]>,
	): () => void;
	emit<K extends keyof Events>(event: K, payload: Events[K]): void;
	listenerCount<K extends keyof Events>(event?: K): number;
	clear(): void;
}

/** Creates a lightweight, snapshot-safe typed event emitter. */
export function createRpcEventEmitter<
	Events extends Record<string, unknown>,
>(): RpcEventEmitter<Events> {
	const channels = new Map<keyof Events, Set<RpcEventListener<never>>>();

	return {
		on<K extends keyof Events>(
			event: K,
			listener: RpcEventListener<Events[K]>,
		): () => void {
			let set = channels.get(event);
			if (!set) {
				set = new Set();
				channels.set(event, set);
			}
			const typedSet = set as Set<RpcEventListener<Events[K]>>;
			typedSet.add(listener);
			return () => {
				typedSet.delete(listener);
				if (typedSet.size === 0) {
					channels.delete(event);
				}
			};
		},

		emit<K extends keyof Events>(event: K, payload: Events[K]): void {
			const set = channels.get(event);
			if (!set || set.size === 0) return;
			for (const listener of [...set] as RpcEventListener<Events[K]>[]) {
				listener(payload);
			}
		},

		listenerCount<K extends keyof Events>(event?: K): number {
			if (event !== undefined) {
				return channels.get(event)?.size ?? 0;
			}
			let total = 0;
			for (const set of channels.values()) {
				total += set.size;
			}
			return total;
		},

		clear(): void {
			channels.clear();
		},
	};
}
