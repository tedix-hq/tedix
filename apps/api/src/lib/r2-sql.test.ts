import { describe, expect, it } from "vite-plus/test";
import { buildToolCallPayloadsQuery } from "./r2-sql";

const TABLE = "default.mcp_tool_calls";
const ORG = "0f0f0f0f-0000-4000-8000-000000000001";

describe("buildToolCallPayloadsQuery", () => {
	it("always scopes by organizationId, then traceId", () => {
		const sql = buildToolCallPayloadsQuery(
			TABLE,
			{ organizationId: ORG, traceId: "trace-001" },
			20,
		);
		expect(sql).toContain(
			`WHERE "organizationId" = '${ORG}' AND "traceId" = 'trace-001'`,
		);
	});

	it("scopes an executionId lookup by organization too", () => {
		const sql = buildToolCallPayloadsQuery(
			TABLE,
			{ organizationId: ORG, executionId: "exec-0001" },
			10,
		);
		expect(sql).toContain(
			`WHERE "organizationId" = '${ORG}' AND "executionId" = 'exec-0001'`,
		);
	});

	it("rejects injection-shaped identifiers outright", () => {
		expect(() =>
			buildToolCallPayloadsQuery(
				TABLE,
				{ organizationId: ORG, traceId: "x' OR '1'='1" },
				5,
			),
		).toThrow(/Invalid traceId/);
		expect(() =>
			buildToolCallPayloadsQuery(
				TABLE,
				{ organizationId: "org' OR 1=1 --", traceId: "trace-001" },
				5,
			),
		).toThrow(/Invalid organizationId/);
		expect(() =>
			buildToolCallPayloadsQuery(
				TABLE,
				{ organizationId: ORG, traceId: "trace-001", toolName: "x'; DROP" },
				5,
			),
		).toThrow(/Invalid toolName/);
	});
});
