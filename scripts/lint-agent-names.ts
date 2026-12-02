#!/usr/bin/env bun

/**
 * Agent-name boundary (`bun run lint:agent-names`): the CLI runner does not
 * branch on which agent it is driving. Behaviour that differs between agents is
 * a capability on the adapter (`AgentCapabilities`) or a trait in
 * `packages/cli/src/agent-traits.ts`. Comparing a value to an agent name
 * ("codex", "devin", ...) is allowed only in adapters, the ACP agent table and
 * the traits file. Older comparisons are recorded per file in
 * `scripts/agent-names-baseline.json`; a count can only go down.
 * `--update-baseline` rewrites the baseline after you removed some.
 */

import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..");
const SRC = join(REPO_ROOT, "packages/cli/src");
const BASELINE_PATH = join(REPO_ROOT, "scripts/agent-names-baseline.json");

export const AGENT_NAMES = [
	"thread-host",
	"devin",
	"codex",
	"opencode",
	"tedi",
	"claude-code",
	"claude",
	"antigravity",
	"cursor",
];

const NAME = AGENT_NAMES.map((n) => n.replace("-", "\\-")).join("|");
const COMPARE_RE = new RegExp(
	`(?:[!=]==?\\s*["'](?:${NAME})["'])|(?:["'](?:${NAME})["']\\s*[!=]==?)`,
	"g",
);

/** The runner: launching, routing and supervising agents. Host install and hook code names hosts by design. */
const RUNNER_RE = /(?:^|\/)(?:lane|supervise)[^/]*\.ts$/;

const ALLOWED_RE =
	/(?:-agent-adapter|-adapter)\.ts$|(?:^|\/)acp-agents\.ts$|(?:^|\/)agent-traits\.ts$|(?:^|\/)integrations\/|(?:^|\/)agent-conformance[^/]*$|\.(?:test|spec)\.ts$|\.test-support\.ts$/;

export function countAgentNameComparisons(text: string): number {
	return (
		text.replace(/\/\*[\s\S]*?\*\/|^\s*\/\/.*$/gm, "").match(COMPARE_RE) ?? []
	).length;
}

function sourceFiles(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory())
			return entry.name === "node_modules" ? [] : sourceFiles(path);
		return /\.tsx?$/.test(entry.name) ? [path] : [];
	});
}

export function scan(): Record<string, number> {
	const counts: Record<string, number> = {};
	for (const path of sourceFiles(SRC)) {
		const rel = relative(REPO_ROOT, path);
		if (!RUNNER_RE.test(rel) || ALLOWED_RE.test(rel)) continue;
		const count = countAgentNameComparisons(readFileSync(path, "utf8"));
		if (count) counts[rel] = count;
	}
	return counts;
}

if (import.meta.main) {
	const counts = scan();
	if (process.argv.includes("--update-baseline")) {
		writeFileSync(BASELINE_PATH, `${JSON.stringify(counts, null, "\t")}\n`);
		console.log(
			`agent-names baseline written (${Object.keys(counts).length} files)`,
		);
		process.exit(0);
	}
	const baseline: Record<string, number> = JSON.parse(
		readFileSync(BASELINE_PATH, "utf8"),
	);
	const failures: string[] = [];
	for (const [file, count] of Object.entries(counts)) {
		const allowed = baseline[file] ?? 0;
		if (count > allowed)
			failures.push(
				`${file}: ${count} agent-name comparisons, ${allowed} allowed. Use an adapter capability or a trait in packages/cli/src/agent-traits.ts.`,
			);
	}
	for (const [file, allowed] of Object.entries(baseline))
		if ((counts[file] ?? 0) < allowed)
			failures.push(
				`${file}: ${counts[file] ?? 0} comparisons left, baseline says ${allowed}. Run bun scripts/lint-agent-names.ts --update-baseline.`,
			);
	if (failures.length) {
		console.error(failures.join("\n"));
		process.exit(1);
	}
	console.log("lint-agent-names: ok");
}
