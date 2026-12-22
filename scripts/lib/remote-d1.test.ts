import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRemoteD1Audit } from "./remote-d1.ts";

test("preserves attributed audit records without exposing SQL", () => {
	const dir = mkdtempSync(join(tmpdir(), "remote-d1-audit-"));
	const log = join(dir, "audit.jsonl");
	try {
		const env = {
			TEDIX_D1_AUDIT_LOG: log,
			TEDIX_AGENT_SESSION: "devin:bitter-astronaut",
		};
		recordRemoteD1Audit(
			{
				transport: "wrangler-d1-execute",
				database: "DB",
				sql: "UPDATE app_tools SET input_schema='{}' WHERE id='abc'",
				caller: "scripts/test.ts",
			},
			env,
		);
		recordRemoteD1Audit(
			{ transport: "rest-d1-query", database: "db-uuid", sql: "SELECT 1" },
			env,
		);

		const written = readFileSync(log, "utf8");
		expect(written).not.toContain("input_schema='{}'");
		const lines = written.trim().split("\n");
		expect(lines).toHaveLength(2);
		expect(JSON.parse(lines[0]!)).toMatchObject({
			actor: "devin:bitter-astronaut",
			transport: "wrangler-d1-execute",
			database: "DB",
			caller: "scripts/test.ts",
			sqlSha256:
				"5e6df57071569ed1e6ebaca2481faedfa979b6b617c3d181bf708bff588c6cac",
		});
		expect(JSON.parse(lines[1]!)).toMatchObject({ database: "db-uuid" });
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
