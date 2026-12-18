/**
 * @file helper-bundle.d.ts
 * @description TypeScript ambient module declarations for Bun text imports of Python helper scripts and Polkit policy XML.
 * @architecture Build-time type shim in `src/bun/` enabling `src/bun/platform/helper-assets.ts` to embed `ops/` assets.
 * @agent_note Keep patterns aligned with `with { type: "text" }` imports in `helper-assets.ts`.
 */

declare module "*.py" {
	const source: string;
	export default source;
}

declare module "*.policy" {
	const xml: string;
	export default xml;
}

declare module "*prune-helper-session" {
	const entry: string;
	export default entry;
}

declare module "*prune-helper-firmware" {
	const entry: string;
	export default entry;
}
