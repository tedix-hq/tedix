import { describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	checkAgainstBaseline,
	discoverAgentNames,
	scan,
	type AgentNameBaseline,
} from "./lint-agent-names";

function writeFixture(root: string, files: Record<string, string>) {
	for (const [rel, content] of Object.entries(files)) {
		const full = join(root, rel);
		mkdirSync(dirname(full), { recursive: true });
		writeFileSync(full, content);
	}
}

function withTempRepo(
	files: Record<string, string>,
	fn: (root: string) => void,
) {
	const root = mkdtempSync(join(tmpdir(), "lint-agent-names-"));
	try {
		writeFixture(root, files);
		fn(root);
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
}

describe("lint-agent-names", () => {
	test("fails when a new comparison replaces an existing baselined comparison in the same file", () => {
		const runner = "packages/cli/src/lane-foo.ts";
		const comparison = '\n\treturn executor === "codex";\n}\n';
		withTempRepo(
			{
				"packages/api-contract/src/schemas/local-executor.ts":
					'export const BuiltInLocalExecutorSchema = z.enum(["codex"]);',
				[runner]: `export function run(executor: string) {${comparison}`,
			},
			(root) => {
				const baseline = scan(root);
				expect(baseline[runner]).toHaveLength(1);
				writeFixture(root, {
					[runner]: `export function retry(executor: string) {${comparison}`,
				});
				const failures = checkAgainstBaseline(scan(root), baseline);
				expect(failures).toEqual([
					expect.stringContaining('retry > executor === "codex"'),
					expect.stringContaining('run > executor === "codex"'),
				]);
			},
		);
	});

	test("scans runner helpers outside lane*/supervise* filename prefixes via the import graph", () => {
		withTempRepo(
			{
				"packages/api-contract/src/schemas/local-executor.ts":
					'export const BuiltInLocalExecutorSchema = z.enum(["codex"]);',
				"packages/cli/src/lane-serve.ts":
					'export { loadHelper } from "./loader";\nexport { adapter } from "./codex-agent-adapter";\n',
				"packages/cli/src/loader.ts":
					"export const loadHelper = () => import(`./helpers/runner-config.js`);\n",
				"packages/cli/src/helpers/runner-config.ts":
					'export function helper(executor: string) { return executor === "codex"; }\n',
				"packages/cli/src/codex-agent-adapter.ts":
					'export function adapter(executor: string) { return executor === "codex"; }\n',
				"packages/cli/src/unrelated-command.ts":
					'export function cmd(executor: string) { return executor === "codex"; }\n',
			},
			(root) => {
				const actual = scan(root);
				expect(Object.keys(actual)).toEqual([
					"packages/cli/src/helpers/runner-config.ts",
				]);
				const failures = checkAgainstBaseline(actual, {});
				expect(failures).toHaveLength(1);
				expect(failures[0]).toContain(
					"packages/cli/src/helpers/runner-config.ts",
				);
			},
		);
	});

	test("derives registered agent names dynamically from schemas, ACP rows, traits, adapters and local-* ids", () => {
		withTempRepo(
			{
				"packages/api-contract/src/schemas/local-executor.ts":
					'export const BuiltInLocalExecutorSchema = z.enum(["alpha"]);',
				"packages/cli/src/acp-agents.ts":
					'export const acpAgents = { beta: { command: "beta" } };\n',
				"packages/cli/src/agent-traits.ts":
					"const TRAITS = { gamma: { followUps: true } };\n",
				"packages/cli/src/delta-agent-adapter.ts": "export const delta = 1;\n",
				"packages/cli/src/lane-check.ts": [
					"export function f(x: string) {",
					'	if (x === (("alpha"))) return 1;',
					"	if (`beta` !== x) return 2;",
					'	if (x == ("gamma" as const)) return 3;',
					'	if (x === "delta") return 4;',
					"	switch (x) { case (`local-custom`): return 5; }",
					'	const example = \'x === "alpha"\'; // x === "delta"',
					"	return 0;",
					"}",
				].join("\n"),
			},
			(root) => {
				expect(discoverAgentNames(root)).toEqual([
					"alpha",
					"beta",
					"delta",
					"gamma",
				]);
				const actual = scan(root);
				expect(actual["packages/cli/src/lane-check.ts"]).toEqual([
					'f > "beta" !== x',
					'f > switch (x) > case "local-custom"',
					'f > x == "gamma"',
					'f > x === "alpha"',
					'f > x === "delta"',
				]);
				expect(checkAgainstBaseline(actual, {})).toHaveLength(5);
			},
		);
	});

	test("real repository passes the committed baseline with zero comparisons in lane-run.ts and lane-serve.ts", () => {
		const actual = scan();
		expect(actual["packages/cli/src/lane-run.ts"]).toBeUndefined();
		expect(actual["packages/cli/src/lane-serve.ts"]).toBeUndefined();
		const baseline = JSON.parse(
			readFileSync(join(import.meta.dir, "agent-names-baseline.json"), "utf8"),
		) as AgentNameBaseline;
		expect(checkAgainstBaseline(actual, baseline)).toEqual([]);
	});
});
