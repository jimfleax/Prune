/**
 * @file sql-text.d.ts
 * @description TypeScript ambient module declaration for Bun text imports of SQL migration files.
 * @architecture Build-time type shim in `src/bun/` enabling `src/bun/engine/db.ts` to embed `migrations/*.sql`.
 * @agent_note Keep aligned with `with { type: "text" }` SQL imports in `src/bun/engine/db.ts`.
 */

declare module "*.sql" {
	const sql: string;
	export default sql;
}
