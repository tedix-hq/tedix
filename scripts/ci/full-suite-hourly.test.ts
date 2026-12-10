import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { workspaceMatrix } from "./full-suite-hourly.mjs";

test("discovers every workspace with tests or types, including new and type-only packages", () => {
	const root = mkdtempSync(join(tmpdir(), "hourly-suite-"));
	try {
		for (const [workspace, scripts] of [
			["apps/new-app", { "test:run": "run-tests", "type-check": "tsc" }],
			["packages/types-only", { "type-check": "tsc" }],
			["packages/tests-only", { "test:run": "run-tests" }],
			["packages/config", {}],
		] as const) {
			mkdirSync(join(root, workspace), { recursive: true });
			writeFileSync(
				join(root, workspace, "package.json"),
				JSON.stringify({ scripts }),
			);
		}
		mkdirSync(join(root, "apps/no-manifest"));
		expect(workspaceMatrix(root).include).toEqual([
			{ workspace: "apps/new-app", test: true, types: true },
			{ workspace: "packages/tests-only", test: true, types: false },
			{ workspace: "packages/types-only", test: false, types: true },
		]);
	} finally {
		rmSync(root, { recursive: true });
	}
});
