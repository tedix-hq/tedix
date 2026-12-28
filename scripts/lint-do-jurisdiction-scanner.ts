import { type Dirent, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { openCleanFiles } from "./clean-file-cache.ts";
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
	let entries: Dirent[];
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		const path = join(dir, entry.name);
		let kind: Pick<Dirent, "isDirectory"> = entry;
		if (entry.isSymbolicLink()) {
			try {
				kind = statSync(path);
			} catch {
				continue;
			}
		}
		if (kind.isDirectory()) {
			if (!SKIPPED_DIRS.has(entry.name)) yield* walk(path);
		} else if (isScanned(path)) {
			yield path;
		}
	}
}

export function collectFindings(repoRoot = REPO_ROOT): readonly Finding[] {
	const findings: Finding[] = [];
	const clean = openCleanFiles({
		root: repoRoot,
		name: "do-jurisdiction",
		scanner: import.meta.url,
	});
	for (const root of SCAN_ROOTS) {
		for (const file of walk(join(repoRoot, root))) {
			const rel = relative(repoRoot, file).replaceAll("\\", "/");
			if (rel === HELPER_MODULE || clean.has(rel)) continue;
			let bytes: Buffer;
			try {
				bytes = readFileSync(file);
			} catch {
				continue;
			}
			const bypasses = findBypasses(bytes.toString("utf8"));
			if (bypasses.length === 0) clean.add(rel, bytes);
			for (const finding of bypasses) {
				findings.push({ ...finding, file: rel });
			}
		}
	}
	clean.save();
	return findings;
}
