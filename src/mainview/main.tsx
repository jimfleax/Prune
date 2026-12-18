/**
 * @file main.tsx
 * @description Webview entry point that initializes the Electrobun RPC bridge and mounts the React root.
 * @architecture Bootstraps `Electroview` via `initElectroview` before rendering `App` into `#root`.
 * @agent_note Must call `initElectroview(Electroview)` before `App` mounts so RPC subscriptions are ready.
 */
import { Electroview } from "electrobun/view";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "./index.css";
import App from "./App";
import { initElectroview } from "./rpc-client";

initElectroview(Electroview);

const rootEl = document.getElementById("root");
if (!rootEl) {
	throw new Error("Root element #root not found");
}

createRoot(rootEl).render(
	<StrictMode>
		<App />
	</StrictMode>,
);
