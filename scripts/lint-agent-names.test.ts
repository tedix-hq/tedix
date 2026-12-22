import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { checkAgainstBaseline, scan } from "./lint-agent-names";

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
				writeFixture(root, {
					[runner]: `export function retry(executor: string) {${comparison}`,
				});
				const failures = checkAgainstBaseline(scan(root), baseline);
				expect(failures).toContainEqual(
					expect.stringContaining("disallowed agent-name comparison"),
				);
				expect(failures).toContainEqual(
					expect.stringContaining("stale baseline entry"),
				);
				writeFixture(root, {
					[runner]: `export function run(executor: string) {${comparison.replace("===", "!==")}`,
				});
				expect(
					checkAgainstBaseline(scan(root), baseline, { allowRemovals: true }),
				).toEqual([
					expect.stringContaining("disallowed agent-name comparison"),
				]);
			},
		);
	});
});
