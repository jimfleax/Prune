/**
 * @file ops/scripts/check-boundaries.ts
 * @description Static architectural import-boundary checker executed via `bun run boundaries`.
 * @architecture Enforces layer isolation across `src/shared/`, `src/mainview/`, `src/bun/platform/`, `src/bun/engine/`, and `src/bun/domains/` (including `electrobun/main` confinement to `src/bun/index.ts`).
 * @agent_note Update this script and its unit tests whenever architectural layer rules or path aliases change.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { relative, resolve } from "node:path";

type Violation = {
	file: string;
	specifier: string;
	rule: string;
};

const ROOT = resolve(import.meta.dir, "../..");
const SRC_ROOT = resolve(ROOT, "src");
const IMPORT_RE =
	/(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g;

function walkTsFiles(dir: string): string[] {
	const files: string[] = [];
	for (const entry of readdirSync(dir)) {
		const fullPath = resolve(dir, entry);
		const stats = statSync(fullPath);
		if (stats.isDirectory()) {
			files.push(...walkTsFiles(fullPath));
		} else if (/\.(ts|tsx)$/.test(entry)) {
			files.push(fullPath);
		}
	}
	return files;
}

function extractDomainSlice(relPath: string, prefix: string): string | null {
	if (!relPath.startsWith(prefix)) return null;
	const rest = relPath.slice(prefix.length);
	const slash = rest.indexOf("/");
	return slash === -1 ? null : rest.slice(0, slash);
}

/** Evaluate architectural import boundary rules for a single source file. */
export function checkFileContent(rel: string, content: string): Violation[] {
	const violations: Violation[] = [];

	for (const match of content.matchAll(IMPORT_RE)) {
		const specifier = match[1] ?? match[2];
		if (!specifier) continue;

		if (rel.startsWith("src/shared/")) {
			if (
				specifier.startsWith("#bun/") ||
				specifier.startsWith("#mainview/") ||
				specifier.startsWith("electrobun/main") ||
				specifier.startsWith("electrobun/bun") ||
				specifier.startsWith("electrobun/view") ||
				specifier.startsWith("node:") ||
				specifier === "bun"
			) {
				violations.push({
					file: rel,
					specifier,
					rule: "src/shared must remain process-neutral (no bun, mainview, or node:* imports)",
				});
			}
		}

		if (rel.startsWith("src/mainview/")) {
			if (
				specifier.startsWith("#bun/") ||
				specifier.includes("../bun/") ||
				specifier.startsWith("electrobun/main") ||
				specifier.startsWith("electrobun/bun") ||
				specifier.startsWith("node:") ||
				specifier === "bun"
			) {
				violations.push({
					file: rel,
					specifier,
					rule: "src/mainview must never import backend or node/bun runtime modules",
				});
			}

			const currentFeature = extractDomainSlice(rel, "src/mainview/features/");
			if (currentFeature && specifier.startsWith("#mainview/features/")) {
				const targetSlice = specifier
					.slice("#mainview/features/".length)
					.split("/")[0];
				if (targetSlice && targetSlice !== currentFeature) {
					violations.push({
						file: rel,
						specifier,
						rule: `Frontend feature '${currentFeature}' must not import sibling feature '${targetSlice}'`,
					});
				}
			}
		}

		if (rel.startsWith("src/bun/")) {
			if (
				specifier.startsWith("#mainview/") ||
				specifier.includes("../mainview/") ||
				specifier.startsWith("electrobun/view")
			) {
				violations.push({
					file: rel,
					specifier,
					rule: "src/bun must never import frontend mainview or electrobun/view modules",
				});
			}

			const isElectrobunMain =
				specifier === "electrobun/main" ||
				specifier.startsWith("electrobun/main/") ||
				specifier === "electrobun/bun" ||
				specifier.startsWith("electrobun/bun/");
			if (isElectrobunMain && rel !== "src/bun/index.ts") {
				violations.push({
					file: rel,
					specifier,
					rule: "Only src/bun/index.ts may import electrobun/main or electrobun/bun (keep runtime, engine, domains, and platform Electrobun-free)",
				});
			}

			if (rel.startsWith("src/bun/platform/")) {
				if (
					specifier.startsWith("#bun/engine/") ||
					specifier.startsWith("#bun/domains/") ||
					specifier.includes("../engine/") ||
					specifier.includes("../domains/")
				) {
					violations.push({
						file: rel,
						specifier,
						rule: "src/bun/platform must remain stateless and must not import engine or domains",
					});
				}
			}

			if (rel.startsWith("src/bun/engine/")) {
				if (
					specifier.startsWith("#bun/domains/") ||
					specifier.includes("../domains/")
				) {
					violations.push({
						file: rel,
						specifier,
						rule: "src/bun/engine must not import domain slices",
					});
				}
			}

			const currentDomain = extractDomainSlice(rel, "src/bun/domains/");
			if (currentDomain) {
				const relEngineIdx = specifier.indexOf("../engine/");
				const engineTarget = specifier.startsWith("#bun/engine/")
					? specifier.slice("#bun/engine/".length)
					: relEngineIdx !== -1
						? specifier.slice(relEngineIdx + "../engine/".length)
						: null;
				if (
					engineTarget !== null &&
					engineTarget !== "index.ts" &&
					engineTarget !== "index"
				) {
					violations.push({
						file: rel,
						specifier,
						rule: `Domain '${currentDomain}' must only import '#bun/engine/index.ts' barrel, not private engine modules`,
					});
				}
			}

			if (currentDomain && specifier.startsWith("#bun/domains/")) {
				const rest = specifier.slice("#bun/domains/".length);
				const parts = rest.split("/");
				const targetDomain = parts[0];
				if (targetDomain && targetDomain !== currentDomain) {
					const isBarrel =
						parts.length === 1 ||
						parts[1] === "index.ts" ||
						parts[1] === "index";
					if (currentDomain !== "overview") {
						violations.push({
							file: rel,
							specifier,
							rule: `Domain '${currentDomain}' must not import sibling domain '${targetDomain}' (only 'overview' may compose domain barrels)`,
						});
					} else if (!isBarrel) {
						violations.push({
							file: rel,
							specifier,
							rule: `Domain '${currentDomain}' must not import internal file from '${targetDomain}'`,
						});
					}
				}
			}
		}
	}

	return violations;
}

function checkFile(filePath: string): Violation[] {
	const rel = relative(ROOT, filePath).replaceAll("\\", "/");
	const content = readFileSync(filePath, "utf8");
	return checkFileContent(rel, content);
}

if (import.meta.main) {
	const files = walkTsFiles(SRC_ROOT);
	const allViolations = files.flatMap(checkFile);

	if (allViolations.length > 0) {
		console.error("Architectural boundary violations detected:");
		for (const v of allViolations) {
			console.error(`  - ${v.file}: '${v.specifier}' (${v.rule})`);
		}
		process.exit(1);
	}

	console.log(`Boundary check passed (${files.length} files scanned).`);
}
