import { describe, expect, it, vi } from "vite-plus/test";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type {
	ToolExecutionContext,
	ToolGatewayRouteState,
} from "./handler-types";
import { TOOL_GATEWAY_READ_TIMEOUT_MS } from "./tool-gateway";
import type { callUpstreamMcpTool } from "./upstream-mcp-client";
import { executeMcpTransport } from "./handler-mcp-transport";

const { upstreamCall } = vi.hoisted(() => ({
	upstreamCall: vi.fn<typeof callUpstreamMcpTool>(),
}));
vi.mock("./upstream-mcp-client", () => ({
	callUpstreamMcpTool: upstreamCall,
}));

const { noteAccountAnswer, recordUpstreamCall } = vi.hoisted(() => ({
	noteAccountAnswer: vi.fn(),
	recordUpstreamCall: vi.fn(),
}));
vi.mock("@tedix/db/queries/refused-accounts", () => ({ noteAccountAnswer }));
vi.mock("@tedix/db/queries/mcp-upstream-health", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/mcp-upstream-health")>()),
	recordUpstreamCall,
}));
vi.mock("@tedix/db/core-store/scope", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/scope")>()),
	coreDb: () => "db",
}));

type SecretReply = { body: unknown; status?: number } | "throw" | "hang";

/**
 * API_SERVICE routes by RPC path: the policy read answers `policy`, the
 * pinned secret release answers `secret` (a status, a throw, or no answer
 * until the request is aborted).
 */
function apiFetchStub(
	policy: unknown,
	secret: SecretReply,
	policyStatus = 200,
) {
	return vi.fn(async (input: unknown, init?: RequestInit) => {
		const request =
			input instanceof Request
				? input
				: new Request(input as string | URL, init);
		const url = request.url;
		if (url.includes("mcpGovernance/resolveToolGateway"))
			return Response.json({ json: policy }, { status: policyStatus });
		if (url.includes("connections/resolveToolGatewaySecret")) {
			if (secret === "throw") throw new Error("binding reset");
			if (secret === "hang")
				return new Promise<Response>((_, reject) => {
					request.signal.addEventListener("abort", () =>
						reject(request.signal.reason),
					);
				});
			return Response.json({ json: secret.body }, { status: secret.status });
		}
		return Response.json({ json: {} });
	});
}

const GATEWAY = {
	endpoint: "https://gw-org-a.example.com/mcp",
	authHeader: "authorization",
	credentialRef: "gateway-key",
	revisionId: "rev_org_a_1",
	version: 3,
};

function gatewayContext(
	policy: unknown,
	secret: SecretReply,
	policyStatus?: number,
) {
	const toolGateway: ToolGatewayRouteState = {};
	const ctx = {
		appId: "app",
		app: { id: "app", organizationId: "org-a" },
		appCapabilities: {},
		env: {
			ENVIRONMENT: "development",
			API_SERVICE: { fetch: apiFetchStub(policy, secret, policyStatus) },
		},
		config,
		toolId: "edit",
		requestId: "request",
		callerIdentity: {
			authType: "tedi",
			tediId: "tedi_1",
			organizationId: "org-a",
			scopes: ["connections.read"],
		},
		toolGateway,
	} as unknown as ToolExecutionContext<ToolConfig>;
	return { ctx, toolGateway };
}

const config = {
	transport: "mcp",
	mcpServerUrl: "https://shared-upstream.example/mcp",
	mcpToolName: "edit",
	auth: { type: "connection", connectionId: "provider", scope: "tenant" },
} as ToolConfig;

describe("organization tool gateway routing", () => {
	it.each([403, 404])(
		"refuses a %i policy read as broken, not retryable",
		async (status) => {
			const { ctx } = gatewayContext(
				{ error: "Unknown organization" },
				{ body: {} },
				status,
			);
			const result = await executeMcpTransport({}, ctx, config, {
				fetchConnectionToken: vi.fn(),
			});
			expect(result.status).toBe(502);
			expect(upstreamCall).not.toHaveBeenCalled();
		},
	);

	it.each([
		["a missing credential", { body: {} }, 502],
		["an unauthorized credential", { body: {}, status: 403 }, 502],
		["a credential service outage", { body: {}, status: 503 }, 503],
		["a thrown credential read", "throw", 503],
	] as const)(
		"stops on %s without fallback",
		async (_label, secret, status) => {
			const { ctx, toolGateway } = gatewayContext({ gateway: GATEWAY }, secret);
			const fetchConnectionToken = vi.fn();
			const result = await executeMcpTransport({}, ctx, config, {
				fetchConnectionToken,
			});
			expect(result.status).toBe(status);
			expect(fetchConnectionToken).not.toHaveBeenCalled();
			expect(upstreamCall).not.toHaveBeenCalled();
			expect(toolGateway.applied).toBeUndefined();
		},
	);

	it("stops a credential read that never answers as unavailable", async () => {
		vi.useFakeTimers();
		try {
			const { ctx } = gatewayContext({ gateway: GATEWAY }, "hang");
			const pending = executeMcpTransport({}, ctx, config, {
				fetchConnectionToken: vi.fn(),
			});
			await vi.advanceTimersByTimeAsync(TOOL_GATEWAY_READ_TIMEOUT_MS);
			const result = await pending;
			expect(result.status).toBe(503);
			expect(upstreamCall).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
		}
	});
});

it("returns 502 for an upstream MCP tool error and preserves the error text and credential receipt", async () => {
	const { ctx } = gatewayContext(null, { body: {} });
	const connectionInstanceId = "11111111-1111-4111-8111-111111111111";
	upstreamCall.mockResolvedValueOnce({
		ok: true,
		era: "modern_2026",
		result: {
			isError: true,
			content: [
				{ type: "text", text: "Edit rejected." },
				{ type: "text", text: "The record is locked." },
			],
		},
	});

	const result = await executeMcpTransport({}, ctx, config, {
		fetchConnectionToken: vi.fn(async () => ({
			token: "test-token",
			status: 200,
			selectedCredential: {
				providerId: "provider",
				organizationId: "org-a",
				scope: "tenant" as const,
				connectionInstanceId,
			},
		})),
	});

	expect(result).toEqual({
		status: 502,
		data: { error: "Edit rejected.\nThe record is locked." },
		upstreamAnswered: true,
		credentialReceipt: {
			scope: "organization",
			providerId: "provider",
			organizationId: "org-a",
			connectionInstanceId,
		},
	});
});

it.each([
	["the provider's own 401", { status: 401, credentialRefused: true }, 1],
	["a consent that changed during the call", { status: 401 }, 0],
	["a server error", { status: 503 }, 0],
] as const)(
	"after %s, records the refused account and the app behind the gateway",
	async (_label, failure, notes) => {
		noteAccountAnswer.mockReset();
		recordUpstreamCall.mockReset();
		const { ctx } = gatewayContext(null, { body: {} });
		upstreamCall.mockResolvedValueOnce({
			ok: false,
			error: "invalid or expired token",
			...failure,
		});
		const selectedCredential = {
			providerId: "provider",
			organizationId: "org-a",
			scope: "user" as const,
			userId: "user-a",
		};
		const result = await executeMcpTransport(
			{},
			{
				...ctx,
				config: { ...config, _sourceAppId: "source-app" } as ToolConfig,
			},
			config,
			{
				fetchConnectionToken: vi.fn(async () => ({
					token: "test-token",
					status: 200,
					selectedCredential,
				})),
			},
		);
		expect(noteAccountAnswer.mock.calls).toEqual(
			notes ? [["db", selectedCredential, false]] : [],
		);
		expect(JSON.stringify(result.data)).toContain("invalid or expired token");
		expect(
			JSON.stringify(result.data).includes(
				"/account/connections?connect=provider",
			),
		).toBe(notes === 1);
		expect(recordUpstreamCall.mock.calls[0]?.[1]).toMatchObject({
			appId: "source-app",
		});
	},
);

it("delegates the Docs read with the verified external actor, without treating its credential as a human JWT", async () => {
	upstreamCall.mockReset().mockRejectedValue(new Error("stop here"));
	const { ctx } = gatewayContext({ gateway: null }, { body: {} });
	const env = {
		...ctx.env,
		PLATFORM_SERVICE_TOKEN: "service",
		DOCS: { fetch: vi.fn() },
	} as unknown as CloudflareEnv;
	await executeMcpTransport(
		{},
		{
			...ctx,
			env,
			bearerToken: "agent-credential",
			callerIdentity: {
				authType: "external_agent",
				externalAgentPrincipalId: "agent-a",
				externalAgentSessionId: "session-a",
				organizationId: "org-a",
				scopes: ["mcp:content.read"],
			},
		},
		{
			endpoint: "",
			transport: "mcp",
			mcpServerUrl: "https://docs-admin.tedix.dev/mcp?org=acme",
			mcpToolName: "list_docs_builds",
		},
		{ fetchConnectionToken: vi.fn() },
	).catch(() => {});
	const headers = new Headers(upstreamCall.mock.calls[0]![0].headers);
	expect(headers.get("Authorization")).toBe("Bearer service");
	expect(headers.get("X-Tedix-Delegated-Scope")).toBe("mcp:content.read");
	expect(headers.get("X-Tedix-Actor-Type")).toBe("external_agent");
	expect(headers.get("X-Tedix-Actor-Id")).toBe("agent-a");
	expect(headers.get("X-Tedix-Agent-Session-Id")).toBe("session-a");
	expect(headers.has("X-Forwarded-Authorization")).toBe(false);
});

describe("CMS and docs site header", () => {
	it.each([
		{
			upstream: "CMS",
			url: "https://builder.tedix.dev/mcp",
			tool: {
				_aggregateCmsSite: "acme-site",
				_aggregateConnectionLabel: "stale",
			},
			site: "acme-site",
		},
		{
			// A mount that names its site in the `org` query parameter.
			upstream: "CMS, from the mount's org parameter",
			url: "https://builder.tedix.dev/mcp",
			tool: {
				_forwardedQueryParams: { org: "second-site" },
				_aggregateConnectionLabel: "stale",
			},
			site: "second-site",
		},
		{
			upstream: "docs, from the mounting organization's site",
			url: "https://docs-admin.tedix.dev/mcp",
			tool: { _aggregateCmsSite: "acme" },
			site: "acme",
		},
		{
			upstream: "CMS with no site",
			url: "https://builder.tedix.dev/mcp",
			tool: { _aggregateConnectionLabel: "ignored" },
			site: undefined,
		},
		{
			upstream: "another provider",
			url: "https://shared-upstream.example/mcp",
			tool: { _aggregateCmsSite: "business" },
			site: undefined,
		},
	])("sends $site to $upstream", async ({ url, tool, site }) => {
		upstreamCall.mockReset().mockRejectedValue(new Error("stop here"));
		const { ctx } = gatewayContext({ gateway: null }, { body: {} });
		const env = {
			...ctx.env,
			PLATFORM_SERVICE_TOKEN: "service",
			CMS: { fetch: vi.fn() },
			DOCS: { fetch: vi.fn() },
		} as unknown as CloudflareEnv;
		await executeMcpTransport(
			{},
			{ ...ctx, env },
			{
				transport: "mcp",
				mcpServerUrl: url,
				mcpToolName: "read",
				...tool,
			} as unknown as ToolConfig,
			{ fetchConnectionToken: vi.fn() },
		).catch(() => {});
		expect(upstreamCall).toHaveBeenCalled();
		const headers = new Headers(upstreamCall.mock.calls[0]![0].headers);
		expect(headers.get("X-Tedix-CMS-Site") ?? undefined).toBe(site);
		expect(headers.has("X-Tedix-Connection-Label")).toBe(false);
	});
});
