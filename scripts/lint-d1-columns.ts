/**
 * DUPLICATE OUTPUT COLUMNS: D1 returns object rows, so two entries of a joined
 * `.select({...})` that resolve to the same column name collapse and shift every
 * later field. Use `prefixedColumns()` or an explicit `sql\`...\`.as("name")` alias.
 */

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import { detachedGitEnv } from "./oss/git-env.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/**
 * Receivers that are never a Drizzle table object, so a `<receiver>.<prop>`
 * match against them is noise rather than a column reference.
 */
const NON_TABLE_RECEIVERS = new Set([
	"sql",
	"count",
	"countDistinct",
	"sum",
	"avg",
	"min",
	"max",
	"Number",
	"String",
	"Boolean",
	"Math",
	"JSON",
	"Object",
	"Array",
	"db",
	"input",
	"row",
	"z",
	"eq",
	"and",
	"or",
	"not",
	"params",
	"options",
	"opts",
	"args",
	"ctx",
	"context",
	"env",
]);

export interface ColumnFinding {
	file: string;
	line: number;
	column: string;
	receivers: string[];
}

/** Split on separators that sit at nesting depth zero and outside strings. */
function splitColumnsTopLevel(source: string, separator: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let quote: string | null = null;
	let current = "";
	for (let index = 0; index < source.length; index += 1) {
		const char = source[index] as string;
		const previous = index > 0 ? source[index - 1] : "";
		if (quote) {
			if (char === quote && previous !== "\\") quote = null;
		} else if (char === '"' || char === "'" || char === "`") {
			quote = char;
		} else if ("([{".includes(char)) {
			depth += 1;
		} else if (")]}".includes(char)) {
			depth -= 1;
		} else if (char === separator && depth === 0) {
			parts.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	if (current.trim()) parts.push(current);
	return parts;
}

/** Index of the brace closing the one that opens at `openIndex`. */
function matchBrace(source: string, openIndex: number): number {
	let depth = 0;
	for (let index = openIndex; index < source.length; index += 1) {
		const char = source[index];
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return index;
		}
	}
	return -1;
}

/**
 * Findings for one source file.
 *
 * Exported so the unit test can drive it against fixture text rather than
 * needing files on disk.
 */
export function findDuplicateOutputColumns(
	file: string,
	text: string,
): ColumnFinding[] {
	const findings: ColumnFinding[] = [];

	// Identifiers bound to a prefixedColumns() result already carry unique
	// output names, so references through them are safe by construction.
	const prefixed = new Set(
		[
			...text.matchAll(
				/(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*prefixedColumns\(/g,
			),
		].map((match) => match[1] as string),
	);

	let cursor = 0;
	for (;;) {
		const selectIndex = text.indexOf(".select({", cursor);
		if (selectIndex === -1) break;
		const open = text.indexOf("{", selectIndex);
		const close = matchBrace(text, open);
		if (close === -1) break;

		const block = text.slice(open + 1, close);
		// Only joined statements can collide across tables. Look ahead from the
		// end of the projection for a join in the same chain.
		const tail = text.slice(close, close + 2000);
		if (/\.(inner|left|right|full)Join\(/.test(tail)) {
			const byColumn = new Map<string, Set<string>>();
			for (const entry of splitColumnsTopLevel(block, ",")) {
				// An explicit alias sets the output name directly — always safe.
				if (/\.as\(/.test(entry)) continue;
				const match = entry.match(
					/:\s*([A-Za-z_$][\w$]*)\.([A-Za-z_$][\w$]*)\s*$/,
				);
				if (!match) continue;
				const receiver = match[1] as string;
				const property = match[2] as string;
				if (NON_TABLE_RECEIVERS.has(receiver) || prefixed.has(receiver)) {
					continue;
				}
				const receivers = byColumn.get(property) ?? new Set<string>();
				receivers.add(receiver);
				byColumn.set(property, receivers);
			}
			for (const [column, receivers] of byColumn) {
				if (receivers.size < 2) continue;
				findings.push({
					file,
					line: text.slice(0, open).split("\n").length,
					column,
					receivers: [...receivers].sort(),
				});
			}
		}
		cursor = close;
	}

	return findings;
}

function listColumnCandidateFiles(): string[] {
	const { spawnSync } =
		require("node:child_process") as typeof import("node:child_process");
	const result = spawnSync(
		"git",
		["ls-files", "apps/**/*.ts", "packages/**/*.ts"],
		{
			cwd: REPO_ROOT,
			encoding: "utf8",
			env: detachedGitEnv(),
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	if (result.status !== 0) {
		throw new Error(`git ls-files failed: ${result.stderr}`);
	}
	return result.stdout
		.split("\n")
		.filter(Boolean)
		.filter((path) => !path.endsWith(".test.ts") && !path.endsWith(".d.ts"));
}

export function columnsMain(): number {
	const asJson = process.argv.includes("--json");
	let files: string[];
	try {
		files = listColumnCandidateFiles();
	} catch (error) {
		console.error((error as Error).message);
		return 2;
	}

	const findings: ColumnFinding[] = [];
	let scanned = 0;
	for (const file of files) {
		let text: string;
		try {
			text = readFileSync(`${REPO_ROOT}${file}`, "utf8");
		} catch {
			continue;
		}
		if (!text.includes(".select({")) continue;
		scanned += 1;
		findings.push(...findDuplicateOutputColumns(file, text));
	}

	if (asJson) {
		console.log(JSON.stringify({ scanned, findings }, null, 2));
		return findings.length > 0 ? 1 : 0;
	}

	if (findings.length === 0) {
		console.log(
			`duplicate-output-columns: OK — ${scanned} projection-bearing files, no joined select shares an output name`,
		);
		return 0;
	}

	console.error("duplicate output columns found:");
	for (const finding of findings) {
		console.error(
			`- ${relative(".", finding.file)}:${finding.line}: "${finding.column}" selected from ${finding.receivers.join(" and ")}`,
		);
	}
	console.error(
		"\nD1 collapses same-named output columns and every later field decodes into the wrong slot.\n" +
			'Fix with prefixedColumns(table, "prefix") or an explicit sql`…`.as("unique_name").',
	);
	return 1;
}
