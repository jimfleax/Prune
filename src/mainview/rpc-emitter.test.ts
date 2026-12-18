/**
 * @file rpc-emitter.test.ts
 * @description Unit tests for `createRpcEventEmitter` and headless safety of `rpc-client`.
 * @architecture Verifies typed event delivery, idempotent unsubscription, snapshot iteration, and `window`-less `rpc-client` imports.
 * @agent_note Run with `bun run test`; do not introduce DOM dependencies here.
 */
import { describe, expect, test } from "bun:test";
import { createRpcEventEmitter } from "./rpc-emitter";

type TestEvents = {
	count: number;
	message: { text: string };
};

describe("createRpcEventEmitter", () => {
	test("delivers typed payloads and supports idempotent unsubscribe", () => {
		const emitter = createRpcEventEmitter<TestEvents>();
		const received: number[] = [];

		const unsub = emitter.on("count", (value) => {
			received.push(value);
		});

		expect(emitter.listenerCount("count")).toBe(1);
		expect(emitter.listenerCount()).toBe(1);

		emitter.emit("count", 1);
		emitter.emit("count", 2);
		expect(received).toEqual([1, 2]);

		unsub();
		unsub();
		emitter.emit("count", 3);

		expect(received).toEqual([1, 2]);
		expect(emitter.listenerCount("count")).toBe(0);
		expect(emitter.listenerCount()).toBe(0);
	});

	test("iterates snapshot safely when listeners unsubscribe during emit", () => {
		const emitter = createRpcEventEmitter<TestEvents>();
		const calls: string[] = [];

		let unsubFirst = () => {};
		unsubFirst = emitter.on("message", (payload) => {
			calls.push(`first:${payload.text}`);
			unsubFirst();
		});
		emitter.on("message", (payload) => {
			calls.push(`second:${payload.text}`);
		});

		emitter.emit("message", { text: "hi" });
		emitter.emit("message", { text: "next" });

		expect(calls).toEqual(["first:hi", "second:hi", "second:next"]);
	});

	test("clear removes all listeners across all event channels", () => {
		const emitter = createRpcEventEmitter<TestEvents>();
		emitter.on("count", () => {});
		emitter.on("message", () => {});

		expect(emitter.listenerCount()).toBe(2);
		emitter.clear();
		expect(emitter.listenerCount("count")).toBe(0);
		expect(emitter.listenerCount("message")).toBe(0);
		expect(emitter.listenerCount()).toBe(0);
	});
});

describe("rpc-client headless safety & emitter routing", () => {
	test("imports safely without window and routes subscribe wrappers via rpcEvents", async () => {
		const mod = await import("./rpc-client");
		expect(mod.initElectroview()).toBeNull();
		expect(mod.getElectroview()).toBeNull();

		const received: boolean[] = [];
		const unsub = mod.subscribeWindowMaximized((payload) => {
			received.push(payload.maximized);
		});

		mod.rpcEvents.emit("windowMaximizedChanged", { maximized: true });
		unsub();
		mod.rpcEvents.emit("windowMaximizedChanged", { maximized: false });

		expect(received).toEqual([true]);
	});
});
