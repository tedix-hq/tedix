import { describe, expect, test } from "bun:test";
import { findRemoteD1Findings } from "./lint-remote-d1.ts";

describe("findRemoteD1Findings", () => {
	test("flags a wrangler d1 execute --remote argv literal", () => {
		const findings = findRemoteD1Findings(
			"scripts/example.ts",
			`const child = spawnSync("bunx", [
	"wrangler",
	"d1",
	"execute",
	databaseName,
	"--remote",
	"--json",
	"--command",
	sql,
]);`,
		);
		expect(findings).toHaveLength(1);
		expect(findings[0]?.kind).toBe("remote-d1 argv");
	});

	test("an audited import does not exempt raw calls elsewhere in the file", () => {
		expect(
			findRemoteD1Findings(
				"packages/db/scripts/check.ts",
				`import { runWrangler } from "./wrangler-command";
const out = runWrangler(["d1", "execute", "DB", "--remote", "--command", sql, "--json"]);`,
			),
		).toHaveLength(1);
		expect(
			findRemoteD1Findings(
				"scripts/seed.ts",
				`import { remoteD1ExecuteArgv } from "./lib/remote-d1.ts";
const argv = ["d1", "execute", "DB", "--remote"];`,
			),
		).toHaveLength(1);
	});
});
