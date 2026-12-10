import { describe, expect, test } from "bun:test";
import { relatedTestTargetsByWorkspace } from "./preflight-test-targets.mjs";

/**
 * A small stand-in repo: one shared package, one app that consumes it, one app
 * that does not, and one workspace with no test runner.
 */
const WORKSPACE_DIRS = [
	"packages/api-contract",
	"packages/untested",
	"apps/mcp",
	"apps/untested",
];

const MANIFESTS: Record<string, { name: string; deps: Set<string> }> = {
	"packages/api-contract": { name: "@tedix/api-contract", deps: new Set() },
	"packages/untested": { name: "@tedix/untested", deps: new Set() },
	"apps/mcp": {
		name: "@tedix/mcp",
		deps: new Set(["@tedix/api-contract", "@tedix/untested"]),
	},
	"apps/untested": { name: "@tedix/untested", deps: new Set() },
};

const io = {
	// apps/untested ships no test runner, so it can never be a target.
	isTestableWorkspace: (dir: string) => dir !== "apps/untested",
	readManifest: (dir: string) => MANIFESTS[dir] ?? null,
	workspaceDirs: WORKSPACE_DIRS,
};

describe("relatedTestTargetsByWorkspace", () => {
	/*
	 * THE REGRESSION. Grouping by owning workspace ran only the shared package's
	 * own tests, so the consumer test that encodes its contract was never
	 * selected. That is how apps/mcp's codemode-auth fail-closed test went red on
	 * main for five days after a change to this exact file. The dependent must
	 * appear here, reaching back out of its own directory for the path.
	 */
	test("runs a changed package's tests in the workspaces that depend on it", () => {
		const targets = relatedTestTargetsByWorkspace(
			["packages/api-contract/src/schemas/mcp-capability-scopes.ts"],
			io,
		);
		expect([...targets.keys()]).toEqual(["apps/mcp", "packages/api-contract"]);
		expect(targets.get("packages/api-contract")).toEqual([
			"src/schemas/mcp-capability-scopes.ts",
		]);
		expect(targets.get("apps/mcp")).toEqual([
			"../../packages/api-contract/src/schemas/mcp-capability-scopes.ts",
		]);
	});
});
