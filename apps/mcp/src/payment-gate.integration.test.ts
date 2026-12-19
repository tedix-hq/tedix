import { createGatewayLedgerApi } from "../test/gateway-ledger";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CachedAppData } from "./mcp/app-context-cache";
import { buildMcpServer } from "./mcp/server-factory";

vi.mock("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
	DurableObject: class {},
	RpcTarget: class {},
	env: {},
	tracing: {
		enterSpan: (_name: string, callback: (span: unknown) => unknown) =>
			callback({ setAttribute: vi.fn() }),
	},
}));

const ORG_ID = "0f0f0f0f-0000-4000-8000-000000000001";
const PAID_ENDPOINT = "/rpc/payments/demoPaidTool";
const UUID = /^[0-9a-f-]{36}$/;

function createApiService() {
	const ledger = createGatewayLedgerApi();
	return {
		fetch: vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request =
				input instanceof Request ? input : new Request(input, init);
			const url = new URL(request.url);
			if (url.pathname === "/rpc/audit/appendChangeRecord") {
				const body = (await request.json()) as {
					json: Parameters<typeof ledger.appendChangeRecord>[0];
				};
				return Response.json({
					json: await ledger.appendChangeRecord(body.json),
				});
			}
			if (url.pathname === "/rpc/skills/listByApp") {
				return Response.json({ json: { skills: [], summaries: [] } });
			}
			if (url.pathname === PAID_ENDPOINT) {
				const body = (await request.json()) as { json?: { topic?: string } };
				return Response.json({
					json: { topic: body.json?.topic, paid: true },
				});
			}
			return Response.json(
				{ code: "NOT_FOUND", message: `Unexpected API path: ${url.pathname}` },
				{ status: 404 },
			);
		}),
	};
}

function createCachedData(): CachedAppData {
	return {
		app: {
			id: "07ed3daf-ce65-480d-846a-9e93e5843461",
			organizationId: ORG_ID,
			name: "PayMesh Demo",
			slug: "paymesh-demo",
			domain: null,
			description: null,
			logoUrl: null,
			customMcpDomain: null,
			openaiChallengeToken: null,
			openaiAppId: null,
			appStoreStatus: "draft",
			visibility: "public",
			discoveryStatus: "scraped",
		},
		tools: [
			{
				id: "a0e5cef4-ae8d-4451-9ef8-056241c57aea",
				toolId: "premium_research_brief",
				toolTypeId: "rpc",
				title: "Premium Research Brief",
				description: "Generate a payment-gated research brief.",
				inputSchema: {
					type: "object",
					properties: { topic: { type: "string" } },
					required: ["topic"],
				},
				outputSchema: null,
				resultStrategy: null,
				widgetAccessible: true,
				authRequired: false,
				visibility: "public",
				meta: null,
				config: {
					transport: "rpc",
					endpoint: "payments/demoPaidTool",
					"x-tedix/payment": {
						enabled: true,
						protocol: "x402",
						mode: "mock",
						amount: "0.01",
						currency: "USDC",
						asset: "USDC",
						network: "solana:devnet",
						recipient: "TedixPayMeshDemo111111111111111111111111111",
						ttlSeconds: 300,
					},
				},
				schemaDialect: "json-schema-2020-12",
				schemaSource: "manual",
				sortOrder: 0,
				enabled: true,
			},
		] as unknown as CachedAppData["tools"],
		metadata: {
			mcpConfig: {
				authMode: "public",
				capabilities: [],
				enforcePolicies: false,
				codeMode: false,
				connectionLabel: "paymesh-demo",
				autoAppendSkillInstructions: false,
			},
		} as CachedAppData["metadata"],
		capabilities: {
			checkout: { enabled: false },
			cart: { enabled: false },
			wishlist: { enabled: false },
			compare: { enabled: false },
			map: { enabled: false },
			externalCta: { enabled: true },
		},
		organizationId: ORG_ID,
		expiresAt: Date.now() + 60_000,
	};
}

async function postRpc<T>(
	apiService: ReturnType<typeof createApiService>,
	method: string,
	params?: Record<string, unknown>,
): Promise<T> {
	const env = {
		ENVIRONMENT: "test",
		MCP_URL: "https://mcp.tedi.club",
		API_URL: "https://api.tedi.club",
		MCP_UI_URL: "https://widget.tedi.club",
		DO_NOT_TRACK: "1",
		API_SERVICE: apiService,
	} as unknown as CloudflareEnv;
	const ctx = {
		waitUntil: (promise: Promise<unknown>) => void promise.catch(() => {}),
		passThroughOnException: () => {},
	} as unknown as ExecutionContext;
	const server = await buildMcpServer(
		createCachedData(),
		undefined,
		env,
		ctx,
		"paymesh-demo",
		"payment-gate-test-trace",
	);
	const response = await mountMcp(
		server,
		new Request("https://paymesh-demo.mcp.tedi.club/mcp", {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
		{ route: "/mcp", cors: { origin: "https://paymesh-demo.mcp.tedi.club" } },
	);
	const text = await response.text();
	const message = (response.headers.get("Content-Type") ?? "").includes(
		"text/event-stream",
	)
		? text
				.split("\n")
				.filter((line) => line.startsWith("data:"))
				.map((line) => JSON.parse(line.slice(5).trim()) as unknown)
				.findLast(
					(entry) =>
						entry !== null && typeof entry === "object" && "id" in entry,
				)
		: JSON.parse(text);
	return (message as { result: T }).result;
}

type ToolResult = {
	isError?: boolean;
	structuredContent?: Record<string, unknown>;
	_meta: Record<string, unknown>;
};

type Requirements = {
	x402Version: number;
	resource: { url: string; mimeType?: string };
	accepts: Array<{
		extra: { requirementId: string; paymentRequestId: string };
	}>;
};

describe("payment-gated MCP tools", () => {
	it("advertises paid tools, refuses an unpaid call with an x402 v2 challenge, and runs the tool once paid", async () => {
		const apiService = createApiService();
		const paidEndpointCalls = () =>
			apiService.fetch.mock.calls.filter(([input]) =>
				String(input instanceof Request ? input.url : input).endsWith(
					PAID_ENDPOINT,
				),
			).length;

		const list = await postRpc<{
			tools: Array<{ name: string; _meta?: Record<string, unknown> }>;
		}>(apiService, "tools/list");
		expect(
			list.tools.find((tool) => tool.name === "premium_research_brief")?._meta,
		).toMatchObject({
			"x-tedix/paymentRequired": true,
			// agents-x402 discovery extension read by Cloudflare buyer agents
			"agents-x402/paymentRequired": true,
			"agents-x402/priceUSD": 0.01,
		});

		const call = {
			name: "premium_research_brief",
			arguments: { topic: "x402" },
		};
		const unpaid = await postRpc<ToolResult>(apiService, "tools/call", call);
		expect(unpaid.isError).toBe(true);
		expect(paidEndpointCalls()).toBe(0);
		const { requirements } = unpaid._meta["x-tedix/payment-required"] as {
			requirements: Requirements;
		};
		expect(requirements).toMatchObject({
			x402Version: 2,
			resource: {
				url: expect.stringContaining(
					"mcp://paymesh-demo/tools/premium_research_brief",
				),
				mimeType: "application/json",
			},
			accepts: [
				{
					network: "solana:devnet",
					amount: "10000",
					payTo: "TedixPayMeshDemo111111111111111111111111111",
					extra: {
						requirementId: expect.stringMatching(/^tedix-x402-/),
						paymentRequestId: expect.stringMatching(UUID),
						toolId: "premium_research_brief",
						mode: "mock",
					},
				},
			],
		});
		expect(unpaid._meta["x402/error"]).toEqual(requirements);

		const requirementId = requirements.accepts[0]?.extra.requirementId;
		const paid = await postRpc<ToolResult>(apiService, "tools/call", {
			...call,
			_meta: {
				"x402/payment": {
					mockPaid: true,
					requirementId,
					toolId: "premium_research_brief",
					amount: "0.01",
					network: "solana:devnet",
				},
			},
		});
		expect(paidEndpointCalls()).toBe(1);
		expect(paid.structuredContent).toMatchObject({ topic: "x402", paid: true });
		expect(paid._meta["x402/payment-response"]).toMatchObject({
			protocol: "x402",
			settled: true,
			mode: "mock",
			requirementId,
			receiptId: expect.stringMatching(UUID),
		});
	});
});
