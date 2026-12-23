/**
 * BOUND PARAMETERS: D1 allows 100 bound parameters per statement, so every
 * `inArray(col, x)` in `packages/db` must be visibly bounded (array literal,
 * `chunkForBoundParams()` chunk, slice window, or constant) or carry a
 * `// bound-params: <reason>` annotation up to three lines above the site.
 */

import { readFileSync } from "node:fs";
import { relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type BoundParamsFinding,
	collectChunkIdentifiers,
	collectConstArrayLiterals,
	isSliceWindow,
	matchParen,
	splitArgsTopLevel,
} from "./lint-d1-bound-params-ast.ts";
import { detachedGitEnv } from "./oss/git-env.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Inline escape hatch: `// bound-params: <reason>` just above the site. */
const ANNOTATION = "bound-params:";

/**
 * Findings for one source file.
 *
 * Exported so the unit test can drive it against fixture text rather than
 * needing files on disk.
 */
export function findUnboundedInArrays(
	file: string,
	text: string,
): BoundParamsFinding[] {
	const findings: BoundParamsFinding[] = [];
	const chunkIdentifiers = collectChunkIdentifiers(text);
	const constArrays = collectConstArrayLiterals(text);
	const lines = text.split("\n");

	const isBoundedIdentifier = (name: string): boolean =>
		chunkIdentifiers.has(name) ||
		name === "chunk" ||
		name.endsWith("Chunk") ||
		constArrays.has(name) ||
		// Imported bounded constants are SCREAMING_SNAKE_CASE by repo
		// convention (enum value lists, status sets).
		/^[A-Z][A-Z0-9_]{2,}$/.test(name);

	const isBoundedExpression = (raw: string): boolean => {
		const expression = raw.trim();
		if (expression.startsWith("[")) {
			// Array literal: bounded unless it spreads an unbounded identifier.
			for (const spread of expression.matchAll(
				/\.\.\.\s*(new\b|[A-Za-z_$][\w$]*)/g,
			)) {
				const target = (spread[1] as string).trim();
				if (target === "new" || !isBoundedIdentifier(target)) return false;
			}
			return true;
		}
		// An inline slice window (`ids.slice(i, i + SIZE)`) is the hand-rolled
		// chunk idiom; a bare cap (`ids.slice(0, 200)`) is not.
		const sliceCall = expression.lastIndexOf(".slice");
		if (sliceCall !== -1) {
			const open = expression.indexOf("(", sliceCall);
			if (open !== -1) {
				const close = matchParen(expression, open);
				if (
					close === expression.length - 1 &&
					isSliceWindow(expression.slice(open + 1, close))
				) {
					return true;
				}
			}
		}
		const identifier = expression.match(/^([A-Za-z_$][\w$]*)\s*$/);
		if (identifier) return isBoundedIdentifier(identifier[1] as string);
		// Member/call chain: bounded when its ROOT is a bounded identifier
		// (`chunk.map((row) => row.id)`); `input.ids`, `x.slice(0, n)` are not.
		const chain = expression.match(/^([A-Za-z_$][\w$]*)\s*[.[]/);
		if (chain) return isBoundedIdentifier(chain[1] as string);
		return false;
	};

	for (const match of text.matchAll(/\binArray\s*(\()/g)) {
		const open = match.index + match[0].length - 1;
		const close = matchParen(text, open);
		if (close === -1) continue;
		const args = splitArgsTopLevel(text.slice(open + 1, close));
		if (args.length < 2) continue;
		const valuesArgument = (args[1] as string).trim();
		if (isBoundedExpression(valuesArgument)) continue;

		const line = text.slice(0, match.index).split("\n").length;
		// Accept the annotation on the same line or in the up-to-three lines
		// above it — enough room for a two-line comment above a wrapped
		// conditional without letting an annotation drift far from its site.
		const annotated = [line - 4, line - 3, line - 2, line - 1].some((index) =>
			(lines[index] ?? "").includes(ANNOTATION),
		);
		if (annotated) continue;

		findings.push({
			file,
			line,
			argument: valuesArgument.replace(/\s+/g, " ").slice(0, 80),
		});
	}

	return findings;
}

function listBoundParamsCandidateFiles(): string[] {
	const { spawnSync } =
		require("node:child_process") as typeof import("node:child_process");
	const result = spawnSync("git", ["ls-files", "packages/db/**/*.ts"], {
		cwd: REPO_ROOT,
		encoding: "utf8",
		env: detachedGitEnv(),
		maxBuffer: 64 * 1024 * 1024,
	});
	if (result.status !== 0) {
		throw new Error(`git ls-files failed: ${result.stderr}`);
	}
	return result.stdout
		.split("\n")
		.filter(Boolean)
		.filter((path) => !path.endsWith(".test.ts") && !path.endsWith(".d.ts"));
}

export function boundParamsMain(): number {
	const asJson = process.argv.includes("--json");
	let files: string[];
	try {
		files = listBoundParamsCandidateFiles();
	} catch (error) {
		console.error((error as Error).message);
		return 2;
	}

	const findings: BoundParamsFinding[] = [];
	let scanned = 0;
	for (const file of files) {
		let text: string;
		try {
			text = readFileSync(`${REPO_ROOT}${file}`, "utf8");
		} catch {
			continue;
		}
		if (!text.includes("inArray(")) continue;
		scanned += 1;
		findings.push(...findUnboundedInArrays(file, text));
	}

	if (asJson) {
		console.log(JSON.stringify({ scanned, findings }, null, 2));
		return findings.length > 0 ? 1 : 0;
	}

	if (findings.length === 0) {
		console.log(
			`bound-params: OK — ${scanned} inArray-bearing files, no unbounded lists`,
		);
		return 0;
	}

	console.error("unbounded inArray() lists found:");
	for (const finding of findings) {
		console.error(
			`- ${relative(".", finding.file)}:${finding.line}: inArray(…, ${finding.argument})`,
		);
	}
	console.error(
		"\nD1 caps bound parameters at 100 per statement; an unchunked IN() list over caller data fails in production only.\n" +
			"Fix with chunkForBoundParams(list, ≤50) from packages/db/src/utils/batch.ts and merge per-chunk rows,\n" +
			`or, when the list is provably bounded by construction, annotate the preceding line with \`// ${ANNOTATION} <reason>\`.`,
	);
	return 1;
}
