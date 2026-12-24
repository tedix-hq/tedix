import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MCP_MODERN_PROTOCOL_VERSION } from "../../packages/mcp-shared/src/protocol";
import { checkGateway, checkHealth } from "./postdeploy-smoke-checks";
import {
	exchangeWorkloadCredential,
	sessionExchangeBody,
	type SmokeClient,
	WORK_LIST_CALLABLE,
} from "./postdeploy-smoke-client";
import { parseArgs } from "./postdeploy-smoke-options";
import { CREDIT_LIMIT_CODE } from "./postdeploy-smoke-validators";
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

const gatewayInfo = {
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
};

const workNative = descriptor(
	"example__list_work_item_cli_rows",
	"workItems/listCliProjection",
);

const workTool = {
	callable: WORK_LIST_CALLABLE,
	authorized: true,
	native: workNative,
};

const healthyClient: SmokeClient = {
	async callTool(name) {
		if (name === "get_info") return gatewayInfo;
		if (name === "search_native_tools") return { results: [workTool] };
		if (name === "get_native_tool_schema")
			return {
				...workTool,
				parameters: { type: "object" },
			};
		throw new Error(`unexpected tool ${name}`);
	},
	async runCode(source) {
		const discover = {
			search: async ({ query }: { query: string }) => ({
				results: [workTool].filter(({ callable }) => callable === query),
			}),
		};
		const result = await new Function("discover", `return (${source})()`)(
			discover,
		);
		return { executionId: "smoke-execution", result };
	},
	async listWork() {
		return { data: [{ id: "x" }], pagination: { total: 3 } };
	},
};

test("Ship smoke exits nonzero when a changed tool violates its live outputSchema", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ship-smoke-"));
	const plan = join(directory, "probes.json");
	const report = join(directory, "report.json");
	const args = { limit: 1, view: "board" };
	const calls: unknown[] = [];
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
					output = await healthyClient.listWork();
				} else if (name === "code") {
					output = await healthyClient.runCode(params.arguments.code);
				} else {
					output = await healthyClient.callTool(name, params.arguments);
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

	test("requests only read scopes and reports credential rejection without the payload", async () => {
		let scopes: unknown;
		await expect(
			exchangeWorkloadCredential(
				"assertion",
				sessionExchangeBody({
					organizationId: ORG,
					principalId: PRINCIPAL,
					sessionKey: "github-actions:smoke",
					mcpUrl: MCP_URL,
				}),
				async (_url, request) => {
					scopes = JSON.parse(String(request?.body)).scopes;
					return Response.json(
						{
							code: "principal_not_found",
							detail: "internal principal details",
						},
						{ status: 404 },
					);
				},
			),
		).rejects.toThrow(
			/^Workload credential exchange failed: HTTP 404 \(principal_not_found\)$/,
		);
		expect(scopes).toEqual([
			"mcp:work.read",
			"mcp:observe.read",
			"mcp:catalog.read",
		]);
	});
});

describe("failure classification", () => {
	test("only a Code Mode credit-limit refusal is a warning", async () => {
		const refusal = (code: string) => async () => {
			throw new Error(`Execution error: Tedix credits refused (${code})`);
		};
		const limited = await checkGateway(
			{ ...healthyClient, runCode: refusal(CREDIT_LIMIT_CODE) },
			ORG,
		);
		expect(limited.filter(({ warning }) => warning)).toEqual([
			expect.objectContaining({
				name: "code mode discover.search",
				ok: true,
				warning: CREDIT_LIMIT_CODE,
			}),
		]);

		const other = await checkGateway(
			{
				...healthyClient,
				runCode: refusal("work_budget_exhausted"),
				listWork: refusal(CREDIT_LIMIT_CODE),
			},
			ORG,
		);
		expect(
			other
				.filter(({ ok }) => !ok)
				.map(({ name }) => name)
				.sort(),
		).toEqual(["code mode discover.search", "work list"]);
	});

	test("an HTTP 200 HTML fallback fails health", async () => {
		const [result] = await checkHealth(
			["https://example.test/health"],
			async () => new Response("<!doctype html><title>App</title>"),
		);
		expect(result).toMatchObject({ ok: false, failureClass: "product" });
	});

	test.each([
		{ label: "matching", sha: "a".repeat(40), ok: true, failureClass: null },
		{ label: "stale", sha: "b".repeat(40), ok: false, failureClass: "product" },
	])(
		"reports the release health result for a $label SHA",
		async ({ sha, ok, failureClass }) => {
			const url = "https://example.test/health";
			const [result] = await checkHealth(
				[url],
				async () => Response.json({ status: "ok", deployedSha: sha }),
				{ [url]: "a".repeat(40) },
			);
			expect(result).toMatchObject({ ok, failureClass });
		},
	);
});
