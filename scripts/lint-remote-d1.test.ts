import { expect, test } from "bun:test";
import { findRemoteD1Findings } from "./lint-remote-d1.ts";

test("flags a raw remote D1 call even when the file imports the audited runner", () => {
	const findings = findRemoteD1Findings(
		"packages/db/scripts/check.ts",
		`import { runWrangler } from "./wrangler-command";
import { spawnSync } from "node:child_process";

runWrangler(auditedArgs);
spawnSync("bunx", ["wrangler", "d1", "execute", databaseName, "--remote", "--command", sql]);`,
	);

	expect(findings).toHaveLength(1);
});
