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
		const baseline: AgentNameBaseline = {
			"packages/cli/src/lane-foo.ts": ['if (executor === "codex") return 1;'],
		};
		withTempRepo(
			{
				"packages/api-contract/src/schemas/local-executor.ts":
					'export const BuiltInLocalExecutorSchema = z.enum(["codex", "devin"]);',
				"packages/cli/src/lane-foo.ts":
					'export function run(executor: string) {\n\tif (executor === "devin") return 1;\n\treturn 0;\n}\n',
			},
			(root) => {
				const actual = scan(root);
				const failures = checkAgainstBaseline(actual, baseline);
				expect(
					failures.some((line) =>
						line.includes("disallowed agent-name comparison"),
					),
				).toBe(true);
				expect(
					failures.some((line) => line.includes("stale baseline entry")),
				).toBe(true);
			},
		);
	});

	test("scans runner helpers outside lane*/supervise* filename prefixes via the import graph", () => {
		withTempRepo(
			{
				"packages/api-contract/src/schemas/local-executor.ts":
					'export const BuiltInLocalExecutorSchema = z.enum(["codex"]);',
				"packages/cli/src/lane-serve.ts":
					'import { helper } from "./custom-helper";\nexport const x = helper;\n',
				"packages/cli/src/custom-helper.ts":
					'export function helper(executor: string) { return executor === "codex"; }\n',
				"packages/cli/src/unrelated-command.ts":
					'export function cmd(executor: string) { return executor === "codex"; }\n',
			},
			(root) => {
				const actual = scan(root);
				expect(Object.keys(actual)).toEqual([
					"packages/cli/src/custom-helper.ts",
				]);
				const failures = checkAgainstBaseline(actual, {});
				expect(failures).toHaveLength(1);
				expect(failures[0]).toContain("packages/cli/src/custom-helper.ts");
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
					'	if (x === "alpha") return 1;',
					'	if (x === "beta") return 2;',
					'	if (x === "gamma") return 3;',
					'	if (x === "delta") return 4;',
					'	if (x === "local-custom") return 5;',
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
				expect(actual["packages/cli/src/lane-check.ts"]).toHaveLength(5);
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
