import { createGatewayLedgerApi } from "../test/gateway-ledger";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { describe, expect, it, vi } from "vite-plus/test";
import type { CachedAppData } from "./mcp/app-context-cache";
import { buildMcpServer } from "./mcp/server-factory";

// The x402 envelope itself (version, x402/error mirror, ids, receipt) is
// covered for direct tool calls in payment-gate.integration.test.ts. This
// file covers what Code Mode adds: an inner paid tool's requirement reaches
// the outer `code` call, and the outer payment proof unlocks the inner call.

vi.mock("./mcp/code-run-admission", () => ({
	admitCodeModeRun: vi.fn(async () => ({ allowed: true })),
	executeMeteredCodeMode: ({
		execute,
	}: {
		execute: (onLoad: () => void) => unknown;
	}) => execute(() => {}),
}));

vi.mock("cloudflare:workers", async (importOriginal) => ({
	...(await importOriginal<typeof import("cloudflare:workers")>()),
	tracing: {
		enterSpan: (_name: string, callback: (span: unknown) => unknown) =>
			callback({ setAttribute: vi.fn() }),
	},
}));

const ORG_ID = "0f0f0f0f-0000-4000-8000-000000000001";
const CODE =
	'async () => await payments.premium_research_brief({ topic: "Solana agent payments" })';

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
			if (url.pathname === "/rpc/payments/demoPaidTool") {
				return Response.json({
					json: { message: "Tedix PayMesh paid tool executed", paid: true },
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
	const now = new Date("2026-05-10T00:00:00.000Z").toISOString();
	return {
		app: {
			id: "07ed3daf-ce65-480d-846a-9e93e5843461",
			organizationId: ORG_ID,
			name: "PayMesh Demo",
			slug: "paymesh-demo",
			domain: null,
			description: "x402 payment-gated MCP app",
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
				createdAt: now,
				updatedAt: now,
			},
		] as unknown as CachedAppData["tools"],
		metadata: {
			mcpConfig: {
				authMode: "public",
				capabilities: [],
				enforcePolicies: false,
				codeMode: true,
				connectionLabel: "paymesh-demo",
				autoAppendSkillInstructions: false,
				toolScopes: { premium_research_brief: [] },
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

type CodeResult = {
	isError?: boolean;
	content: Array<{ text: string }>;
	_meta: Record<string, unknown>;
};

async function callCode(
	apiService: ReturnType<typeof createApiService>,
	params: Record<string, unknown>,
): Promise<CodeResult> {
	const env = {
		ENVIRONMENT: "test",
		MCP_URL: "https://mcp.tedi.club",
		API_URL: "https://api.tedi.club",
		MCP_UI_URL: "https://widget.tedi.club",
		DO_NOT_TRACK: "1",
		API_SERVICE: apiService,
		LOADER: {},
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
		"codemode-payment-test-trace",
		undefined,
		undefined,
		"code",
	);
	const response = await mountMcp(
		server,
		new Request("https://paymesh-demo.mcp.tedi.club/mcp", {
			method: "POST",
			headers: {
				Accept: "application/json, text/event-stream",
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "code", ...params },
			}),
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
	return (message as { result: CodeResult }).result;
}

describe("Code Mode payment-gated tools", () => {
	it("surfaces the inner tool's requirement and settles outer payment proof from _meta or arguments", async () => {
		const apiService = createApiService();
		const unpaid = await callCode(apiService, { arguments: { code: CODE } });
		expect(unpaid.isError).toBe(true);
		const requirements = (
			unpaid._meta["x-tedix/payment-required"] as {
				requirements: {
					resource: { url: string };
					accepts: Array<{
						network: string;
						amount: string;
						extra: { requirementId: string };
					}>;
				};
			}
		).requirements;
		expect(requirements.resource.url).toContain(
			"mcp://paymesh-demo/tools/premium_research_brief",
		);
		expect(requirements.accepts[0]).toMatchObject({
			network: "solana:devnet",
			amount: "10000",
		});

		const requirementId = requirements.accepts[0]?.extra.requirementId;
		const payment = {
			mockPaid: true,
			requirementId,
			toolId: "premium_research_brief",
			amount: "0.01",
			network: "solana:devnet",
		};
		// Hosts that can send request _meta attach the proof there; hosts that
		// cannot (Codex) pass it as a `payment` argument with a structured call.
		const paidCalls = [
			{ arguments: { code: CODE }, _meta: { "x402/payment": payment } },
			{
				arguments: {
					invocation: {
						callable: "payments.premium_research_brief",
						args: { topic: "Solana agent payments" },
					},
					payment,
				},
				_meta: { host: "codex" },
			},
		];
		for (const params of paidCalls) {
			const paid = await callCode(apiService, params);
			expect(paid.content[0]?.text).toContain(
				"Tedix PayMesh paid tool executed",
			);
			expect(paid._meta["x402/payment-response"]).toMatchObject({
				protocol: "x402",
				mode: "mock",
				requirementId,
				settled: true,
				ledger: { table: "mcp_payment_events" },
			});
		}
	});
});
