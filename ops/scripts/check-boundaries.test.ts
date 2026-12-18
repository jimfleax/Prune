/**
 * @file ops/scripts/check-boundaries.test.ts
 * @description Unit tests for the architectural import-boundary checker.
 * @architecture Verifies `checkFileContent` rules, specifically ensuring `electrobun/main` and `electrobun/bun` imports are restricted to `src/bun/index.ts`.
 * @agent_note Run via `bun run test` or `bun run check`.
 */
import { describe, expect, test } from "bun:test";
import { checkFileContent } from "./check-boundaries.ts";

describe("check-boundaries electrobun/main restriction", () => {
	test("allows src/bun/index.ts to import electrobun/main and electrobun/bun", () => {
		expect(
			checkFileContent(
				"src/bun/index.ts",
				'import { BrowserWindow } from "electrobun/main";\nimport { Utils } from "electrobun/bun";',
			),
		).toEqual([]);
	});

	test("forbids electrobun/main and electrobun/bun in all other src/bun files", () => {
		const forbiddenFiles = [
			{
				rel: "src/bun/runtime.ts",
				code: 'import { BrowserWindow } from "electrobun/main";',
			},
			{
				rel: "src/bun/runtime.test.ts",
				code: 'import { BrowserWindow } from "electrobun/main";',
			},
			{
				rel: "src/bun/extra-module.ts",
				code: 'import { Utils } from "electrobun/bun";',
			},
			{
				rel: "src/bun/engine/jobs.ts",
				code: 'import { BrowserWindow } from "electrobun/main/sub";',
			},
			{
				rel: "src/bun/domains/storage/service.ts",
				code: 'import { Utils } from "electrobun/bun/sub";',
			},
			{
				rel: "src/bun/platform/exec.ts",
				code: 'import { BrowserView } from "electrobun/main";',
			},
		];

		for (const { rel, code } of forbiddenFiles) {
			const violations = checkFileContent(rel, code);
			expect(violations).toHaveLength(1);
			expect(violations[0]?.file).toBe(rel);
		}
	});
});
