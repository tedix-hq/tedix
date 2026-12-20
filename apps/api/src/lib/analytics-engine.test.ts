import { MCP_ANALYTICS_BLOB } from "@tedix/api-contract/schemas/mcp-analytics-fields";
import { afterEach, describe, expect, test } from "vite-plus/test";
import {
	getAppMetricsFromAE,
	getAppToolBreakdownFromAE,
} from "./analytics-engine";
import { getExecutionDrilldownFromAE } from "./analytics-engine-executions";
import { getExternalAgentValidationSloFromAE } from "./analytics-engine-protocol";

const realFetch = globalThis.fetch;

const env = {
	CF_ACCOUNT_ID: "account",
	CF_ANALYTICS_TOKEN: "token",
	ANALYTICS_ENGINE_DATASET: "dataset",
	WIDGET_ANALYTICS_DATASET: "widget-dataset",
} as unknown as CloudflareEnv;

function captureAEQueries(rowsForQuery: (sql: string) => object[] = () => []) {
	const queries: string[] = [];
	globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
		const sql = String(init?.body ?? "");
		queries.push(sql);
		const data = rowsForQuery(sql);
		return new Response(
			JSON.stringify({
				rows: data.length,
				rows_before_limit_at_least: data.length,
				data,
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;
	return queries;
}

afterEach(() => {
	globalThis.fetch = realFetch;
});

describe("Analytics Engine org scoping", () => {
	test("validation SLO query escapes and filters by the organization", async () => {
		const queries = captureAEQueries();
		await getExternalAgentValidationSloFromAE(
			env,
			"org-'quoted",
			"2026-08-21T00:00:00.000Z",
			"2026-08-21T23:59:59.000Z",
		);
		expect(queries[0]).toContain("org-\\'quoted");
	});

	test("execution drilldown scopes the query to the caller's org", async () => {
		const queries = captureAEQueries();
		await getExecutionDrilldownFromAE(env, "exec-1", "org-1");
		expect(queries[0]).toContain(
			`${MCP_ANALYTICS_BLOB.executionId} = 'exec-1'`,
		);
		expect(queries[0]).toContain(
			`${MCP_ANALYTICS_BLOB.organizationId} = 'org-1'`,
		);
	});
});

test("app tool breakdown excludes direct app calls from the correlated query", async () => {
	const queries = captureAEQueries((sql) =>
		sql.includes("AS executionId") ? [{ executionId: "exec-1" }] : [],
	);

	await getAppToolBreakdownFromAE(
		env,
		"app-1",
		"2026-08-21T00:00:00.000Z",
		"2026-08-21T01:00:00.000Z",
	);

	const breakdownQueries = queries.filter((sql) => sql.includes("AS toolName"));
	expect(breakdownQueries).toHaveLength(2);
	expect(breakdownQueries[0]).toContain(
		`${MCP_ANALYTICS_BLOB.appId} = 'app-1'`,
	);
	expect(breakdownQueries[1]).toContain(
		`${MCP_ANALYTICS_BLOB.executionId} IN ('exec-1')`,
	);
	expect(breakdownQueries[1]).toContain(
		`${MCP_ANALYTICS_BLOB.appId} != 'app-1'`,
	);
});

describe("Analytics Engine SQL typing", () => {
	test("app metrics never mix integer _sample_interval with a decimal literal in IF()", async () => {
		const queries = captureAEQueries();
		await getAppMetricsFromAE(
			env,
			"app-1",
			"2026-08-21T00:00:00.000Z",
			"2026-08-21T01:00:00.000Z",
		);
		const metricQueries = queries.filter((sql) => sql.includes("failedCalls"));
		expect(metricQueries.length).toBeGreaterThan(0);
		for (const sql of metricQueries) {
			expect(sql).not.toMatch(/_sample_interval,\s*0\.0\)/);
		}
	});
});
