import { describe, expect, test } from "bun:test";
import { verifyD1Restore } from "./lifecycle";

const ACCOUNT = "test-account";

function jsonResponse(status: number, body: unknown): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("verifyD1Restore", () => {
	function verifyFetch(counts: Record<string, unknown>): typeof fetch {
		return (async (input: RequestInfo | URL, init?: RequestInit) => {
			const url = String(input);
			const body = JSON.parse(String(init?.body));
			const db = url.includes("/db-src/") ? "src" : "tgt";
			if (String(body.sql).includes("sqlite_master")) {
				return jsonResponse(200, {
					success: true,
					result: [{ results: [{ name: "a" }, { name: "b" }] }],
				});
			}
			const table = /FROM "(\w+)"/.exec(String(body.sql))?.[1] ?? "?";
			const value = counts[`${db}.${table}`];
			if (value === undefined) {
				return jsonResponse(400, {
					success: false,
					errors: [{ code: 7500, message: "no such table" }],
				});
			}
			return jsonResponse(200, {
				success: true,
				result: [{ results: [{ "count(*)": value }] }],
			});
		}) as typeof fetch;
	}

	test("a table missing from the target fails the verification", async () => {
		const result = await verifyD1Restore({
			accountId: ACCOUNT,
			apiToken: "t",
			sourceDatabaseId: "db-src",
			targetDatabaseId: "db-tgt",
			fetchImplementation: verifyFetch({
				"src.a": 3,
				"tgt.a": 3,
				"src.b": 2,
			}),
		});
		expect(result.ok).toBe(false);
		const missing = result.tables.find((t) => t.table === "b");
		expect(missing?.targetRows).toBeNull();
		expect(missing?.match).toBe(false);
	});
});
