import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import {
	isScanned,
	lineOf,
	maskSource,
} from "./lint-do-jurisdiction-source.ts";

const REPO_ROOT = fileURLToPath(new URL("..", import.meta.url));
const SCAN_ROOTS = ["apps", "packages"] as const;

/**
 * The one module permitted to address Durable Object namespaces directly.
 * Everything else goes through its exports.
 */
const HELPER_MODULE = "packages/worker-kit/src/durable-objects.ts";

const BANNED_METHODS = [
	"idFromName",
	"idFromString",
	"newUniqueId",
	"getByName",
	"jurisdiction",
] as const;

const METHOD_CALL_RE = new RegExp(
	`\\.(${BANNED_METHODS.join("|")})\\s*\\(`,
	"g",
);
const BRACKET_RE = new RegExp(
	`\\[\\s*["'](${BANNED_METHODS.join("|")})["']\\s*\\]`,
	"g",
);

const SKIPPED_DIRS = new Set([
	"node_modules",
	"dist",
	"build",
	"out",
	".wrangler",
	".turbo",
	".next",
	"coverage",
	"templates",
]);

interface Finding {
	readonly file: string;
	readonly line: number;
	readonly method: string;
}

/** Every banned addressing call in one source file (masked view). */
export function findBypasses(source: string): readonly Finding[] {
	const structural = maskSource(source, true);
	const commentsOnly = maskSource(source, false);
	const findings: Finding[] = [];

	for (const match of structural.matchAll(METHOD_CALL_RE)) {
		findings.push({
			file: "",
			line: lineOf(source, match.index),
			method: match[1]!,
		});
	}
	for (const match of commentsOnly.matchAll(BRACKET_RE)) {
		findings.push({
			file: "",
			line: lineOf(source, match.index),
			method: `["${match[1]!}"]`,
		});
	}
	return findings.sort((a, b) => a.line - b.line);
}

function* walk(dir: string): Generator<string> {
	let entries: string[];
	try {
		entries = readdirSync(dir);
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry);
		let stat;
		try {
			stat = statSync(path);
		} catch {
			continue;
		}
		if (stat.isDirectory()) {
			if (!SKIPPED_DIRS.has(entry)) yield* walk(path);
		} else if (isScanned(path)) {
			yield path;
		}
	}
}

export function collectFindings(repoRoot = REPO_ROOT): readonly Finding[] {
	const findings: Finding[] = [];
	for (const root of SCAN_ROOTS) {
		for (const file of walk(join(repoRoot, root))) {
			const rel = relative(repoRoot, file).replaceAll("\\", "/");
			if (rel === HELPER_MODULE) continue;
			let source: string;
			try {
				source = readFileSync(file, "utf8");
			} catch {
				continue;
			}
			for (const finding of findBypasses(source)) {
				findings.push({ ...finding, file: rel });
			}
		}
	}
	return findings;
}
