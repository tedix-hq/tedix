import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordRemoteD1Audit } from "./remote-d1.ts";

describe("recordRemoteD1Audit", () => {
	test("appends one JSON line with the actor and a SQL fingerprint, never the SQL", () => {
		const dir = mkdtempSync(join(tmpdir(), "remote-d1-audit-"));
		const log = join(dir, "audit.jsonl");
		try {
			const env = {
				TEDIX_D1_AUDIT_LOG: log,
				TEDIX_AGENT_SESSION: "devin:bitter-astronaut",
			} as NodeJS.ProcessEnv;
			const sql = "UPDATE app_tools SET input_schema='{}' WHERE id='abc'";
			const record = recordRemoteD1Audit(
				{
					transport: "wrangler-d1-execute",
					database: "DB",
					sql,
					caller: "scripts/test.ts",
				},
				env,
			);
			expect(record.actor).toBe("devin:bitter-astronaut");
			expect(record.sqlSha256).toBe(
				createHash("sha256").update(sql, "utf8").digest("hex"),
			);
			const written = readFileSync(log, "utf8");
			expect(written).not.toContain("input_schema='{}'");
			const lines = written.trim().split("\n");
			expect(lines).toHaveLength(1);
			expect(JSON.parse(lines[0]!)).toMatchObject({
				actor: "devin:bitter-astronaut",
				transport: "wrangler-d1-execute",
				database: "DB",
				caller: "scripts/test.ts",
			});
			recordRemoteD1Audit(
				{ transport: "rest-d1-query", database: "db-uuid", sql: "SELECT 1" },
				env,
			);
			expect(readFileSync(log, "utf8").trim().split("\n")).toHaveLength(2);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
