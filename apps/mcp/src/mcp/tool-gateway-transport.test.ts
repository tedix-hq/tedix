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
		credentialReceipt: {
			scope: "organization",
			providerId: "provider",
			organizationId: "org-a",
			connectionInstanceId,
		},
	});
});
