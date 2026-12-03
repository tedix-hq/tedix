#!/usr/bin/env bun

/**
 * Agent-name boundary (`bun run lint:agent-names`): the CLI runner does not
 * branch on which agent it is driving. Behaviour that differs between agents is
 * a capability on the adapter (`AgentCapabilities`) or a trait in
 * `packages/cli/src/agent-traits.ts`. Comparing a value to a registered agent
 * name is allowed only in adapters, the ACP agent table, the traits file, and
 * non-runner host-integration/hook code.
 *
 * Coverage is derived dynamically:
 * - Registered agent names come from `BuiltInLocalExecutorSchema`,
 *   `acp-agents.ts`, `agent-traits.ts`, `*-agent-adapter.ts` filenames, and
 *   configured `local-*` executor ids.
 * - Runner files are discovered by walking local imports from runner
 *   entrypoints (`lane*.ts`, `supervise*.ts`, `agent-runtime.ts`, etc.),
 *   stopping at adapter/host-integration boundaries.
 * - Legacy comparisons are tracked individually per file in
 *   `scripts/agent-names-baseline.json` (not by count), so replacing an old
 *   comparison with a new one fails the gate.
 *
 * `--update-baseline` rewrites the baseline after removing legacy comparisons.
 */

import {
	existsSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const BASELINE_REL = "scripts/agent-names-baseline.json";

const RUNNER_SEED_RE =
	/^(?:lane|supervise|agent-(?:runtime|adapter|process|options|failure|unavailable)|runner-|dispatch|lease-renewer).*\.tsx?$/;

const EXEMPT_RE =
	/(?:-agent-adapter|-adapter|-lane-thread|-lane-turn|-lane-env|-lane-security|-work-bridge|-work-result|-config|-stream|-thread)\.ts$|(?:^|\/)(?:acp-agents|acp-lane-session|acp-process|acp-model|agent-traits|thread-host|agent-host-(?:setup|grant|remove)|host-ancestry)\.ts$|(?:^|\/)(?:hooks|integrations|fixtures)\/|\.(?:test|spec)\.tsx?$|\.(?:test-support|fixture)\.ts$/;

const CONFIGURED_EXECUTOR_PATTERN = "local-[a-z0-9]+(?:-[a-z0-9]+)*";

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripCommentsPreserveLines(text: string): string {
	return text.replace(
		/"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|`(?:\\.|[^`\\])*`|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g,
		(match) => {
			if (match.startsWith("/*")) return match.replace(/[^\n]/g, " ");
			if (match.startsWith("//")) return " ".repeat(match.length);
			return match;
		},
	);
}

function extractBalancedBlock(text: string, startIndex: number): string {
	let depth = 0;
	let inQuote: string | null = null;
	let escaped = false;
	for (let i = startIndex; i < text.length; i++) {
		const ch = text[i]!;
		if (inQuote) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === inQuote) inQuote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			inQuote = ch;
			continue;
		}
		if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return text.slice(startIndex, i + 1);
		}
	}
	return text.slice(startIndex);
}

function extractTopLevelObjectKeys(objectLiteral: string): string[] {
	const keys: string[] = [];
	let depth = 0;
	let inQuote: string | null = null;
	let escaped = false;
	for (let i = 0; i < objectLiteral.length; i++) {
		const ch = objectLiteral[i]!;
		if (inQuote) {
			if (escaped) {
				escaped = false;
				continue;
			}
			if (ch === "\\") {
				escaped = true;
				continue;
			}
			if (ch === inQuote) inQuote = null;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			inQuote = ch;
			continue;
		}
		if (ch === "{") {
			depth++;
			if (depth === 1) {
				const rest = objectLiteral.slice(i + 1);
				const first = /^\s*(?:["']([^"']+)["']|([a-zA-Z_$][\w$-]*))\s*:/.exec(
					rest,
				);
				if (first) keys.push((first[1] ?? first[2])!);
			}
		} else if (ch === "}") {
			depth--;
		} else if (ch === "," && depth === 1) {
			const rest = objectLiteral.slice(i + 1);
			const next = /^\s*(?:["']([^"']+)["']|([a-zA-Z_$][\w$-]*))\s*:/.exec(
				rest,
			);
			if (next) keys.push((next[1] ?? next[2])!);
		}
	}
	return keys;
}

/**
 * Derive registered agent names from the repository's canonical declarations:
 * - BuiltInLocalExecutorSchema in packages/api-contract/src/schemas/local-executor.ts
 * - acpAgents keys in packages/cli/src/acp-agents.ts
 * - TRAITS keys in packages/cli/src/agent-traits.ts
 * - `<name>-agent-adapter.ts` filenames in packages/cli/src/
 */
export function discoverAgentNames(repoRoot = REPO_ROOT): string[] {
	const names = new Set<string>();

	const localExecutorPath = join(
		repoRoot,
		"packages/api-contract/src/schemas/local-executor.ts",
	);
	if (existsSync(localExecutorPath)) {
		const text = stripCommentsPreserveLines(
			readFileSync(localExecutorPath, "utf8"),
		);
		const enumMatch =
			/BuiltInLocalExecutorSchema\s*=\s*z\.enum\s*\(\s*\[([\s\S]*?)\]\s*\)/.exec(
				text,
			);
		if (enumMatch) {
			for (const lit of enumMatch[1]!.matchAll(/["']([^"']+)["']/g)) {
				if (lit[1]) names.add(lit[1]);
			}
		}
	}

	const acpAgentsPath = join(repoRoot, "packages/cli/src/acp-agents.ts");
	if (existsSync(acpAgentsPath)) {
		const text = stripCommentsPreserveLines(
			readFileSync(acpAgentsPath, "utf8"),
		);
		const match = /\bacpAgents\s*=\s*\{/.exec(text);
		if (match) {
			const block = extractBalancedBlock(
				text,
				match.index + match[0].length - 1,
			);
			for (const key of extractTopLevelObjectKeys(block)) names.add(key);
		}
	}

	const traitsPath = join(repoRoot, "packages/cli/src/agent-traits.ts");
	if (existsSync(traitsPath)) {
		const text = stripCommentsPreserveLines(readFileSync(traitsPath, "utf8"));
		const match = /\bTRAITS\b[^=]*=\s*\{/.exec(text);
		if (match) {
			const block = extractBalancedBlock(
				text,
				match.index + match[0].length - 1,
			);
			for (const key of extractTopLevelObjectKeys(block)) names.add(key);
		}
	}

	const cliSrc = join(repoRoot, "packages/cli/src");
	if (existsSync(cliSrc)) {
		for (const entry of readdirSync(cliSrc, { withFileTypes: true })) {
			if (!entry.isFile()) continue;
			const match = /^([a-z0-9-]+)-agent-adapter\.ts$/.exec(entry.name);
			if (match?.[1] && match[1] !== "acp") names.add(match[1]);
		}
	}

	return [...names].sort();
}

export function buildComparisonRegex(agentNames: readonly string[]): RegExp {
	const nameAlternation = [
		...agentNames.map(escapeRegExp),
		CONFIGURED_EXECUTOR_PATTERN,
	].join("|");
	return new RegExp(
		`(?:[!=]==?\\s*["'](?:${nameAlternation})["'])|(?:["'](?:${nameAlternation})["']\\s*[!=]==?)|(?:\\bcase\\s+["'](?:${nameAlternation})["']\\s*:)`,
		"g",
	);
}

/**
 * Extract normalized signatures for each agent-name comparison in a source file.
 * Each comparison produces one normalized line signature so replacing an old
 * comparison with a new one changes the signature multiset and fails the gate.
 */
export function findAgentNameComparisons(
	text: string,
	agentNames: readonly string[] = discoverAgentNames(),
): string[] {
	const cleaned = stripCommentsPreserveLines(text);
	const regex = buildComparisonRegex(agentNames);
	const signatures: string[] = [];
	for (const match of cleaned.matchAll(regex)) {
		const start = match.index ?? 0;
		const end = start + match[0].length;
		const lineStart = cleaned.lastIndexOf("\n", start - 1) + 1;
		const nextNewline = cleaned.indexOf("\n", end);
		const lineEnd = nextNewline === -1 ? cleaned.length : nextNewline;
		const normalized = cleaned
			.slice(lineStart, lineEnd)
			.replace(/\s+/g, " ")
			.trim();
		signatures.push(normalized);
	}
	return signatures.sort();
}

export function countAgentNameComparisons(
	text: string,
	agentNames: readonly string[] = discoverAgentNames(),
): number {
	return findAgentNameComparisons(text, agentNames).length;
}

function resolveLocalImport(
	fromFile: string,
	specifier: string,
): string | null {
	if (!specifier.startsWith(".")) return null;
	const base = resolve(dirname(fromFile), specifier);
	for (const candidate of [
		base,
		`${base}.ts`,
		`${base}.tsx`,
		join(base, "index.ts"),
		join(base, "index.tsx"),
	]) {
		if (
			existsSync(candidate) &&
			statSync(candidate).isFile() &&
			/\.tsx?$/.test(candidate)
		)
			return candidate;
	}
	return null;
}

/**
 * Discover all runner source files by walking local imports from runner
 * entrypoints inside `packages/cli/src`, stopping at exempt adapter and
 * host-integration boundaries.
 */
export function discoverRunnerFiles(repoRoot = REPO_ROOT): string[] {
	const src = join(repoRoot, "packages/cli/src");
	if (!existsSync(src)) return [];

	const queue: string[] = [];
	for (const entry of readdirSync(src, { withFileTypes: true })) {
		if (!entry.isFile()) continue;
		if (RUNNER_SEED_RE.test(entry.name)) {
			queue.push(join(src, entry.name));
		}
	}

	const visited = new Set<string>();
	const importRe =
		/(?:(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)?|import\s*\(\s*)["'](\.[^"']+)["']/g;

	while (queue.length > 0) {
		const file = queue.shift()!;
		const rel = relative(repoRoot, file).replace(/\\/g, "/");
		if (visited.has(file) || EXEMPT_RE.test(rel)) continue;
		visited.add(file);
		const text = stripCommentsPreserveLines(readFileSync(file, "utf8"));
		for (const match of text.matchAll(importRe)) {
			const spec = match[1];
			if (!spec) continue;
			const target = resolveLocalImport(file, spec);
			if (target && target.startsWith(src) && !visited.has(target)) {
				queue.push(target);
			}
		}
	}

	return [...visited].sort();
}

export type AgentNameBaseline = Record<string, string[]>;

export function scan(repoRoot = REPO_ROOT): AgentNameBaseline {
	const agentNames = discoverAgentNames(repoRoot);
	const findings: AgentNameBaseline = {};
	for (const path of discoverRunnerFiles(repoRoot)) {
		const rel = relative(repoRoot, path).replace(/\\/g, "/");
		const comparisons = findAgentNameComparisons(
			readFileSync(path, "utf8"),
			agentNames,
		);
		if (comparisons.length) findings[rel] = comparisons;
	}
	return findings;
}

function multisetCounts(items: readonly string[]): Map<string, number> {
	const map = new Map<string, number>();
	for (const item of items) map.set(item, (map.get(item) ?? 0) + 1);
	return map;
}

export function checkAgainstBaseline(
	actual: AgentNameBaseline,
	baseline: AgentNameBaseline,
): string[] {
	const failures: string[] = [];
	const files = new Set([...Object.keys(actual), ...Object.keys(baseline)]);
	for (const file of [...files].sort()) {
		const actualCounts = multisetCounts(actual[file] ?? []);
		const baselineCounts = multisetCounts(baseline[file] ?? []);
		for (const [sig, count] of actualCounts) {
			const allowed = baselineCounts.get(sig) ?? 0;
			if (count > allowed) {
				failures.push(
					`${file}: disallowed agent-name comparison (${count} found, ${allowed} baselined): ${sig}. Use an adapter capability or a trait in packages/cli/src/agent-traits.ts.`,
				);
			}
		}
		for (const [sig, allowed] of baselineCounts) {
			const count = actualCounts.get(sig) ?? 0;
			if (count < allowed) {
				failures.push(
					`${file}: stale baseline entry (${count} left, ${allowed} baselined): ${sig}. Run bun scripts/lint-agent-names.ts --update-baseline.`,
				);
			}
		}
	}
	return failures;
}

if (import.meta.main) {
	const baselinePath = join(REPO_ROOT, BASELINE_REL);
	const actual = scan(REPO_ROOT);
	if (process.argv.includes("--update-baseline")) {
		writeFileSync(baselinePath, `${JSON.stringify(actual, null, "\t")}\n`);
		const total = Object.values(actual).reduce(
			(sum, list) => sum + list.length,
			0,
		);
		console.log(
			`agent-names baseline written (${Object.keys(actual).length} files, ${total} comparisons)`,
		);
		process.exit(0);
	}
	const baseline: AgentNameBaseline = JSON.parse(
		readFileSync(baselinePath, "utf8"),
	);
	const failures = checkAgainstBaseline(actual, baseline);
	if (failures.length) {
		console.error(failures.join("\n"));
		process.exit(1);
	}
	console.log("lint-agent-names: ok");
}
