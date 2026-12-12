import { describe, expect, it, vi } from "vite-plus/test";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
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
});
