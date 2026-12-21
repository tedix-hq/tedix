import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_MODERN_PROTOCOL_VERSION } from "../../packages/mcp-shared/src/protocol";
import {
	CREDIT_LIMIT_CODE,
	type CheckResult,
	checkGateway,
	checkHealth,
	healthProblem,
} from "./postdeploy-smoke-checks";
import {
	exchangeWorkloadCredential,
	sessionExchangeBody,
	type SmokeClient,
	WORK_LIST_CALLABLE,
} from "./postdeploy-smoke-client";
import { parseArgs } from "./postdeploy-smoke-options";
import { runSmoke } from "./postdeploy-smoke";

const ORG = "00000000-0000-4000-8000-000000000001";
const PRINCIPAL = "00000000-0000-4000-8000-000000000002";
const MCP_URL = "https://example-gateway.example.test/mcp";

const freshness = {
	source: "manual",
	sourceRef: "@tedix/api-contract/schemas/tools:Example",
	sourceHash: "abc123",
	syncedAt: "2026-10-01T00:00:00.000Z",
};

function descriptor(name: string, endpoint: string) {
	return {
		name,
		toolRowId: `${name}-row`,
		endpoint,
		eligible: true,
		authorized: true,
		schemaFreshness: freshness,
	};
}

function info(overrides: Record<string, unknown> = {}) {
	return {
		name: "Example gateway",
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "app-1",
			appSlug: "example",
			organizationId: ORG,
			actor: { authType: "external_agent" },
			nativeTransportAvailable: true,
		},
		nativeCatalog: {
			status: "usable",
			search: descriptor("search_native_tools", "catalog/search"),
			describe: descriptor("get_native_tool_schema", "catalog/describe"),
		},
		...overrides,
	};
}

const workNative = descriptor(
	"example__list_work_item_cli_rows",
	"workItems/listCliProjection",
);

function healthyClient(overrides: Partial<SmokeClient> = {}): SmokeClient {
	return {
		async callTool(name) {
			if (name === "get_info") return info();
			if (name === "search_native_tools")
				return {
					results: [
						{
							callable: WORK_LIST_CALLABLE,
							authorized: true,
							native: workNative,
						},
					],
				};
			if (name === "get_native_tool_schema")
				return {
					callable: WORK_LIST_CALLABLE,
					authorized: true,
					native: workNative,
					parameters: { type: "object" },
				};
			throw new Error(`unexpected tool ${name}`);
		},
		async runCode(source) {
			const discover = {
				search: async (args: unknown) => {
					expect(args).toEqual({ query: WORK_LIST_CALLABLE, limit: 1 });
					return { results: [{ callable: WORK_LIST_CALLABLE }] };
				},
			};
			const result = await new Function("discover", `return (${source})()`)(
				discover,
			);
			return { executionId: "smoke-execution", result };
		},
		async listWork() {
			return {
				view: "board",
				data: [{ id: "x" }],
				pagination: { limit: 1, offset: 0, total: 3, hasMore: true },
			};
		},
		...overrides,
	};
}

test("Ship smoke exits nonzero when a changed tool violates its live outputSchema", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ship-smoke-"));
	const plan = join(directory, "probes.json");
	const report = join(directory, "report.json");
	const args = { limit: 1, view: "board" };
	const calls: unknown[] = [];
	const gateway = healthyClient();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { id, method, params } = await request.json();
			let result: unknown;
			if (method === "server/discover") {
				result = { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] };
			} else {
				expect(method).toBe("tools/call");
				const name = params.name;
				let output: unknown;
				if (name === workNative.name) {
					calls.push(params.arguments);
					output = await gateway.listWork();
				} else if (name === "code") {
					output = await gateway.runCode(params.arguments.code);
				} else {
					output = await gateway.callTool(name, params.arguments);
					if (
						name === "get_native_tool_schema" &&
						params.arguments.includeOutputSchema
					)
						output = {
							...(output as object),
							annotations: { readOnlyHint: true },
							outputSchema: {
								type: "object",
								required: ["data"],
								properties: { data: { type: "string" } },
							},
						};
				}
				result = {
					resultType: "complete",
					content: [],
					structuredContent: output,
				};
			}
			return Response.json({ jsonrpc: "2.0", id, result });
		},
	});
	try {
		await Bun.write(plan, JSON.stringify({ [WORK_LIST_CALLABLE]: args }));
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "postdeploy-smoke.ts"),
				"--mcp-url",
				server.url.href,
				"--organization",
				ORG,
				"--mcp-schema-probes",
				plan,
				"--report",
				report,
			],
			{
				env: { TEDIX_MCP_BEARER_TOKEN: "test-smoke-token" },
				stdout: "pipe",
				stderr: "inherit",
			},
		);
		const stdout = await new Response(child.stdout).text();
		expect({ exitCode: await child.exited, stdout }).toMatchObject({
			exitCode: 1,
		});
		const receipt = await Bun.file(report).json();
		expect(receipt.ok).toBe(false);
		expect(
			receipt.results.filter((result: { ok: boolean }) => !result.ok),
		).toEqual([
			expect.objectContaining({
				name: `MCP outputSchema ${WORK_LIST_CALLABLE}`,
				failureClass: "product",
				detail: "MCP structuredContent does not validate against outputSchema",
			}),
		]);
		expect(calls).toEqual([args]);
	} finally {
		await server.stop(true);
		await rm(directory, { recursive: true, force: true });
	}
});

describe("workload credential", () => {
	test("Ship fails with missing gateway variables even when health passes", async () => {
		const options = parseArgs([
			"--health",
			'data:application/json,{"status":"ok"}',
		]);
		const results = await runSmoke(options, {
			SMOKE_MCP_URL: "",
			SMOKE_ORGANIZATION_ID: "",
			SMOKE_PRINCIPAL_ID: PRINCIPAL,
		});
		expect(results).toMatchObject([
			{ ok: true },
			{ name: "workload credential", ok: false, failureClass: "infra" },
		]);
		expect((await runSmoke(options, {})).map(({ ok }) => ok)).toEqual([true]);
	});

	test("reports the rejection code, never the payload", async () => {
		await expect(
			exchangeWorkloadCredential(
				"assertion",
				sessionExchangeBody({
					organizationId: ORG,
					principalId: PRINCIPAL,
					sessionKey: "github-actions:smoke",
					mcpUrl: MCP_URL,
				}),
				async () =>
					Response.json({ code: "principal_not_found" }, { status: 404 }),
			),
		).rejects.toThrow("HTTP 404 (principal_not_found)");
	});
});

describe("failure classification", () => {
	test("only a Code Mode credit-limit refusal is a warning", async () => {
		const refusal = (code: string) => async () => {
			throw new Error(`Execution error: Tedix credits refused (${code})`);
		};
		const byName = (results: CheckResult[]) =>
			Object.fromEntries(results.map((r) => [r.name, r]));
		const limited = byName(
			await checkGateway(
				healthyClient({ runCode: refusal(CREDIT_LIMIT_CODE) }),
				ORG,
			),
		);
		expect(limited["code mode discover.search"]).toMatchObject({
			ok: true,
			warning: CREDIT_LIMIT_CODE,
		});
		expect(limited["work list"]).toMatchObject({ ok: true });
		expect(limited["work list"]?.warning).toBeUndefined();

		const other = byName(
			await checkGateway(
				healthyClient({
					runCode: refusal("work_budget_exhausted"),
					listWork: refusal(CREDIT_LIMIT_CODE),
				}),
				ORG,
			),
		);
		expect(other["code mode discover.search"]).toMatchObject({ ok: false });
		expect(other["work list"]).toMatchObject({ ok: false });
	});

	test("health SHA mismatch is a product fault and successful checks have no failure class", async () => {
		const url = "https://example.test/health";
		const results = await checkHealth(
			[url],
			async () => Response.json({ status: "ok", deployedSha: "a".repeat(40) }),
			{ [url]: "b".repeat(40) },
		);
		expect(results[0]).toMatchObject({ ok: false, failureClass: "product" });
		expect(
			healthProblem(
				200,
				JSON.stringify({ deployedSha: "a".repeat(40) }),
				"a".repeat(40),
			),
		).toBeNull();
		expect(
			(await checkHealth([url], async () => Response.json({ status: "ok" })))[0]
				?.failureClass,
		).toBeNull();
	});
});
