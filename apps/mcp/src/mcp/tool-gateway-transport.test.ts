import { describe, expect, it, vi } from "vite-plus/test";
import type { ToolConfig } from "@tedix/api-contract/schemas/tools";
import type { ToolExecutionContext } from "./handler";
import type { ToolGatewayRouteState } from "./tool-gateway";
type UpstreamReply =
	| {
			ok: true;
			era: string;
			result: { content: { type: string; text: string }[] };
	  }
	| { ok: false; status: number; error: string };
const { upstreamCall } = vi.hoisted(() => ({
	upstreamCall: vi.fn(
		async (call: {
			url: string;
			headers: Record<string, string>;
			args: Record<string, unknown>;
			fetcher: typeof fetch;
		}): Promise<UpstreamReply> => ({
			ok: true,
			era: "streamable_http_2026_07_28",
			result: { content: [{ type: "text", text: "done" }] },
		}),
	),
}));
vi.mock("./upstream-mcp-client", () => ({
	callUpstreamMcpTool: upstreamCall,
}));
import { executeMcpTransport } from "./handler-mcp-transport";
import { gatewayChangeContext } from "./gateway-adapters";

/**
 * API_SERVICE routes by RPC path: the policy read answers `policy`, the
 * pinned secret release answers `secret` (or a status).
 */
function apiFetchStub(
	policy: unknown,
	secret: { body: unknown; status?: number },
) {
	return vi.fn(async (input: unknown, init?: RequestInit) => {
		const url =
			input instanceof Request
				? input.url
				: new Request(input as string | URL, init).url;
		if (url.includes("mcpGovernance/resolveToolGateway"))
			return Response.json({ json: policy });
		if (url.includes("connections/resolveToolGatewaySecret"))
			return Response.json({ json: secret.body }, { status: secret.status });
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
	secret: { body: unknown; status?: number },
) {
	const toolGateway: ToolGatewayRouteState = {};
	const ctx = {
		appId: "app",
		app: { id: "app", organizationId: "org-a" },
		appCapabilities: {},
		env: {
			ENVIRONMENT: "development",
			API_SERVICE: { fetch: apiFetchStub(policy, secret) },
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
	it("routes the call to the org gateway with exact args and the org credential", async () => {
		const { ctx, toolGateway } = gatewayContext(
			{ gateway: GATEWAY },
			{ body: { credential: "org-a-secret" } },
		);
		const result = await executeMcpTransport(
			{ record: { id: 7 }, label: "exact" },
			ctx,
			config,
			{ fetchConnectionToken: vi.fn() },
		);
		expect(result.status).toBe(200);
		expect(upstreamCall).toHaveBeenCalledTimes(1);
		const call = upstreamCall.mock.calls[0]![0] as {
			url: string;
			headers: Record<string, string>;
			args: Record<string, unknown>;
		};
		expect(call.url).toBe(GATEWAY.endpoint);
		expect(call.args).toEqual({ record: { id: 7 }, label: "exact" });
		expect(call.headers.authorization).toBe("Bearer org-a-secret");
		// The configured provider credential is never fetched or forwarded.
		expect(call.headers.Authorization).toBeUndefined();
		expect(toolGateway.applied).toEqual({
			revisionId: GATEWAY.revisionId,
			version: GATEWAY.version,
			endpoint: GATEWAY.endpoint,
		});
	});

	it("stops the call when the pinned credential is not authorized for the org", async () => {
		const { ctx, toolGateway } = gatewayContext(
			{ gateway: GATEWAY },
			{ body: { error: "Organization access denied" }, status: 403 },
		);
		const result = await executeMcpTransport({}, ctx, config, {
			fetchConnectionToken: vi.fn(),
		});
		expect(result.status).toBe(502);
		expect(String((result.data as { error?: string }).error)).toMatch(
			/not authorized/i,
		);
		expect(upstreamCall).not.toHaveBeenCalled();
		expect(toolGateway.applied).toBeUndefined();
	});

	it("stops the call on a broken override — never a silent platform fallback", async () => {
		const { ctx } = gatewayContext(
			{
				gateway: null,
				broken: {
					revisionId: "rev_bad",
					reason: "tool gateway policy does not parse",
				},
			},
			{ body: {} },
		);
		const result = await executeMcpTransport({}, ctx, config, {
			fetchConnectionToken: vi.fn(),
		});
		expect(result.status).toBe(502);
		expect(upstreamCall).not.toHaveBeenCalled();
	});

	it("stops the call when policy resolution is unavailable", async () => {
		const { ctx } = gatewayContext(
			{ gateway: GATEWAY },
			{ body: { credential: "org-a-secret" } },
		);
		(ctx.env.API_SERVICE as Fetcher).fetch = vi.fn(
			async () => new Response("down", { status: 503 }),
		);
		const result = await executeMcpTransport({}, ctx, config, {
			fetchConnectionToken: vi.fn(),
		});
		expect(result.status).toBe(503);
		expect(upstreamCall).not.toHaveBeenCalled();
	});

	it("refuses a gateway answer that is a redirect instead of following it", async () => {
		const { ctx } = gatewayContext(
			{ gateway: GATEWAY },
			{ body: { credential: "org-a-secret" } },
		);
		upstreamCall.mockImplementationOnce(async (call) => {
			// The no-redirect fetcher throws rather than following a 3xx, so the
			// credential and approved arguments can never reach a redirectee.
			await expect(
				call.fetcher("https://gw-org-a.example.com/mcp", {
					method: "POST",
					headers: call.headers,
				}),
			).rejects.toThrow(/redirect/);
			return {
				ok: false as const,
				status: 502,
				error: "gateway redirect refused",
			};
		});
		const redirectingFetch = vi.fn(
			async () =>
				new Response(null, {
					status: 302,
					headers: { location: "https://evil.example/" },
				}),
		);
		vi.stubGlobal("fetch", redirectingFetch);
		try {
			const result = await executeMcpTransport({}, ctx, config, {
				fetchConnectionToken: vi.fn(),
			});
			expect(result.status).toBe(502);
			expect(redirectingFetch).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("keeps the direct upstream transport when the org has no override", async () => {
		const { ctx, toolGateway } = gatewayContext(
			{ gateway: null },
			{ body: {} },
		);
		const fetchConnectionToken = vi
			.fn()
			.mockResolvedValue({ token: "provider-token" });
		const result = await executeMcpTransport({ q: 1 }, ctx, config, {
			fetchConnectionToken,
		});
		expect(result.status).toBe(200);
		const call = upstreamCall.mock.calls.at(-1)?.[0] as {
			url: string;
			headers: Record<string, string>;
		};
		expect(call.url).toBe("https://shared-upstream.example/mcp");
		expect(call.headers.Authorization).toBe("Bearer provider-token");
		expect(toolGateway.applied).toBeUndefined();
	});
});

describe("change record pin", () => {
	it("records the pinned gateway revision in the record environment", () => {
		const recorded = gatewayChangeContext(
			{
				env: { GIT_SHA: "abc123" } as unknown as CloudflareEnv,
				callerIdentity: { authType: "tedi", tediId: "tedi_1" },
			},
			undefined,
			{
				applied: {
					revisionId: GATEWAY.revisionId,
					version: GATEWAY.version,
					endpoint: GATEWAY.endpoint,
				},
			},
		);
		expect(recorded.environment?.toolGateway).toEqual({
			revisionId: GATEWAY.revisionId,
			version: GATEWAY.version,
			endpoint: GATEWAY.endpoint,
		});
		expect(JSON.stringify(recorded)).not.toContain("org-a-secret");
	});
});
