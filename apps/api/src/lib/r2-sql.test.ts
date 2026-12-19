import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	buildToolCallPayloadsQuery,
	getToolCallPayloadsFromR2,
	R2_SQL_TIMEOUT_MS,
	R2SqlInputError,
	R2SqlQueryError,
} from "./r2-sql";

const TABLE = "default.mcp_tool_calls";
const ORG = "0f0f0f0f-0000-4000-8000-000000000001";

describe("getToolCallPayloadsFromR2", () => {
	afterEach(() => vi.unstubAllGlobals());

	it.each(["payloads", "test-account_payloads"])(
		"queries the Basin SQL bucket and returns rows with warehouse setting %s",
		async (warehouse) => {
			const fetch = vi.fn(async (url: string, init: RequestInit) => {
				const body = JSON.parse(String(init.body));
				if (
					url !==
						"https://api.sql.cloudflarestorage.com/api/v1/accounts/test-account/basin-sql/query/payloads" ||
					body.warehouse !== "test-account_payloads"
				) {
					return new Response(null, { status: 404 });
				}
				expect(body.query).toContain(
					`WHERE "organizationId" = '${ORG}' AND "traceId" = 'trace-001'`,
				);
				return Response.json({
					success: true,
					result: { rows: [{ traceId: "trace-001", outputBody: "payload" }] },
				});
			});
			vi.stubGlobal("fetch", fetch);

			const rows = await getToolCallPayloadsFromR2(
				{
					CF_ACCOUNT_ID: "test-account",
					CF_R2_SQL_TOKEN: "test-only",
					R2_SQL_WAREHOUSE: warehouse,
				} as CloudflareEnv,
				{ organizationId: ORG, traceId: "trace-001" },
			);

			expect(rows).toMatchObject([
				{ traceId: "trace-001", outputBody: "payload" },
			]);
		},
	);

	it("raises R2SqlQueryError when the request hangs past the timeout", async () => {
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		const timeoutSpy = vi
			.spyOn(AbortSignal, "timeout")
			.mockImplementation(() => realTimeout(20));
		const fetch = vi.fn(
			(_url: string, init: RequestInit) =>
				new Promise<Response>((_resolve, reject) => {
					init.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					);
				}),
		);
		vi.stubGlobal("fetch", fetch);

		try {
			const error = await getToolCallPayloadsFromR2(
				{
					CF_ACCOUNT_ID: "test-account",
					CF_R2_SQL_TOKEN: "test-only",
					R2_SQL_WAREHOUSE: "payloads",
				} as CloudflareEnv,
				{ organizationId: ORG, traceId: "trace-001" },
			).catch((e: unknown) => e);

			expect(timeoutSpy).toHaveBeenCalledWith(R2_SQL_TIMEOUT_MS);
			expect(error).toBeInstanceOf(R2SqlQueryError);
			expect(error).toMatchObject({ status: 504 });
		} finally {
			timeoutSpy.mockRestore();
		}
	});
});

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

	it("refuses an organization-wide read without a trace or execution id", () => {
		expect(() =>
			buildToolCallPayloadsQuery(TABLE, { organizationId: ORG }, 5),
		).toThrow(R2SqlInputError);
	});
});
