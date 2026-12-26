import type { PoppyOperationPrincipal } from "@tedix/api-contract/schemas/personal-agent-operation";
import { afterEach, expect, it, vi } from "vite-plus/test";
import {
	personalAgentOperationResponse,
	POPPY_APPROVAL_META_KEY,
	setPersonalAgentOperationRequest,
} from "./mcp/personal-agent-operations";
import { handleMcpRequest } from "./mcp-request";
import { declaredPoppyExtensions } from "./poppy-extensions";
import type { ResolvedApp } from "./resolution-types";

afterEach(() => vi.unstubAllGlobals());

const organizationId = "org-example";
const principal: PoppyOperationPrincipal = {
	clientId: "https://agent.example/agent.json",
	userId: "visitor",
	sessionId: "session-1",
};
const approval = {
	operation_id: "s_example",
	revision: "1791487200-example",
	approver: "user",
};
const operation = {
	operation_id: approval.operation_id,
	revision: approval.revision,
	terms: { action: "Exchange an item", tool: "exchange_item", arguments: {} },
	expires_at: "2026-10-08T12:20:00.000Z",
};
const perform = {
	status: "perform",
	approvalRequestId: "poppy-operation:1",
	attempt: 1,
	idempotencyKey: "poppy-operation-1",
	approvedAt: "2026-10-08T12:00:00.000Z",
	approver: "user",
};
const app = {
	id: "app-example",
	slug: "store",
	name: "Store",
	organizationId,
	visibility: "public",
	metadata: { mcpConfig: { authMode: "public" } },
};
const resolvedApp = {
	app,
	metadata: app.metadata,
	tools: [
		{
			id: "tool-row",
			toolId: "exchange_item",
			title: "Exchange item",
			description: "Exchange an item",
			toolTypeId: "external",
			inputSchema: {
				type: "object",
				properties: { size: { type: "string" } },
			},
			config: {
				transport: "external",
				baseUrl: "https://shop.example",
				endpoint: "/exchanges",
				method: "POST",
			},
			annotations: { readOnlyHint: false, destructiveHint: true },
			enabled: true,
		},
	],
} as unknown as ResolvedApp;

/** Drive the real MCP endpoint; only the API decision and the shop are fakes. */
async function callTool(options: {
	decision?: object;
	shop?: () => Promise<Response>;
	meta?: object;
	declared?: boolean;
	identified?: boolean;
	settle?: () => Response;
}) {
	const settled: Record<string, unknown>[] = [];
	const asked: Record<string, unknown>[] = [];
	const shop = vi.fn(
		async (_url: unknown, _init?: RequestInit) =>
			(await options.shop?.()) ?? Response.json({ exchange: "ex-1" }),
	);
	vi.stubGlobal("fetch", shop);
	const env = {
		ENVIRONMENT: "test",
		API_SERVICE: {
			fetch: async (request: Request) => {
				const { pathname } = new URL(request.url);
				const body = (await request.json().catch(() => ({}))) as {
					json: Record<string, unknown>;
				};
				if (pathname.endsWith("/personalAgentOperation")) {
					asked.push(body.json);
					return Response.json({ json: options.decision });
				}
				if (pathname.endsWith("/personalAgentOperationSettle")) {
					settled.push(body.json);
					return (
						options.settle?.() ?? Response.json({ json: { settled: true } })
					);
				}
				if (pathname.includes("resolveToolGateway"))
					return Response.json({ json: { gateway: null } });
				if (pathname.includes("/skills/")) return Response.json({ json: [] });
				// The change ledger answers with the record it stored.
				return Response.json({ json: body.json ?? null });
			},
		},
	} as unknown as CloudflareEnv;
	const ctx = { waitUntil: () => {} } as unknown as ExecutionContext;
	setPersonalAgentOperationRequest(ctx, {
		organizationId,
		tools: new Set(["exchange_item"]),
		declared: options.declared ?? true,
		...(options.identified === false ? {} : { principal }),
	});
	const response = personalAgentOperationResponse(
		ctx,
		await handleMcpRequest(
			new Request("https://store.example/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
					"MCP-Protocol-Version": "2025-06-18",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: {
						name: "exchange_item",
						arguments: { size: "M" },
						...(options.meta ? { _meta: options.meta } : {}),
					},
				}),
			}),
			resolvedApp,
			env,
			ctx,
			undefined,
			undefined,
			undefined,
			{ clientId: principal.clientId, sessionId: principal.sessionId },
		),
		"store.example",
	);
	const body = await response.json<{
		result?: {
			isError?: boolean;
			structuredContent?: Record<string, unknown>;
			content: Array<{ text: string }>;
		};
	}>();
	return { response, result: body.result, shop, settled, asked };
}
const approved = { [POPPY_APPROVAL_META_KEY]: approval };

it("returns the operation and calls nothing until it is approved", async () => {
	const { response, result, shop, asked } = await callTool({
		decision: { status: "approval_required", action: "Exchange", operation },
	});
	expect(response.status).toBe(200);
	expect(result).toMatchObject({
		isError: true,
		structuredContent: { operation },
	});
	expect(asked).toMatchObject([{ arguments: { size: "M" }, principal }]);
	expect(shop).not.toHaveBeenCalled();
});

it("never returns an operation to a request that cannot use one", async () => {
	for (const options of [{ declared: false }, { identified: false }]) {
		const { result, shop, asked } = await callTool(options);
		expect(result?.isError).toBe(true);
		expect(result?.structuredContent?.operation).toBeUndefined();
		expect(asked).toEqual([]);
		expect(shop).not.toHaveBeenCalled();
	}
});

it("performs an approved action with the operation's idempotency key", async () => {
	const { response, result, shop, settled, asked } = await callTool({
		decision: perform,
		meta: approved,
	});
	expect(response.status).toBe(200);
	expect(result).toMatchObject({ structuredContent: { exchange: "ex-1" } });
	expect(asked).toMatchObject([{ approval }]);
	expect(shop).toHaveBeenCalledTimes(1);
	expect(
		new Headers(shop.mock.calls[0]![1]?.headers).get("Idempotency-Key"),
	).toBe(perform.idempotencyKey);
	expect(settled).toMatchObject([
		{
			outcome: "performed",
			attempt: 1,
			response: { structuredContent: { exchange: "ex-1" } },
		},
	]);
});

it("asks a signed-out Session to sign in for an account's operation", async () => {
	const { response, shop } = await callTool({
		decision: { status: "account_required" },
		meta: approved,
	});
	expect(response.status).toBe(401);
	expect(response.headers.get("WWW-Authenticate")).toBe(
		'Bearer resource_metadata="https://store.example/.well-known/oauth-protected-resource", scope="poppy:mcp"',
	);
	expect(shop).not.toHaveBeenCalled();
});

it("repeats the first answer without a second action", async () => {
	const response = { content: [{ type: "text", text: "Exchanged." }] };
	const { result, shop } = await callTool({
		decision: { status: "answered", response },
		meta: approved,
	});
	expect(result).toMatchObject({
		...response,
		// The shop wrote this text, so a repeat is as untrusted as the first.
		_meta: { "com.tedix/trust": { integrity: "untrusted" } },
	});
	expect(result?.isError).toBeFalsy();
	expect(shop).not.toHaveBeenCalled();
});

it.each([
	["the shop times out", { shop: () => Promise.reject(new Error("timeout")) }],
	[
		"the shop fails after it got the request",
		{ shop: async () => Response.json({}, { status: 500 }) },
	],
	[
		"the answer could not be recorded",
		{ settle: () => new Response(null, { status: 500 }) },
	],
	[
		"another request is performing it",
		{ decision: { status: "outcome_unknown" } },
	],
])("answers 503 with Retry-After when %s", async (_case, options) => {
	const { response } = await callTool({
		decision: perform,
		meta: approved,
		...options,
	});
	expect(response.status).toBe(503);
	expect(response.headers.get("Retry-After")).toBe("5");
});

it("passes on a refusal by the shop and keeps it as the answer", async () => {
	const { response, result, settled } = await callTool({
		decision: perform,
		meta: approved,
		shop: async () => Response.json({ error: "Sold out" }, { status: 422 }),
	});
	expect(response.status).toBe(200);
	expect(result?.isError).toBe(true);
	expect(settled).toMatchObject([{ outcome: "refused" }]);
});

it("reads declared extensions only from a valid list with offered versions", () => {
	const declared = (value: string) =>
		declaredPoppyExtensions(new Headers({ "Poppy-Extensions": value }));
	expect(
		declared('"operations";v="3", "links";v="1";x=?1, "a.example/b";v="2"'),
	).toEqual(["operations", "links"]);
	for (const value of [
		'"operations";v="1"',
		'"operations"',
		'"operations";v=3',
		"operations;v=3",
		'"operations";v="3",',
		'"operations";v="3" "links";v="1"',
		'("operations";v="3")',
	])
		expect(declared(value), value).toEqual([]);
});
