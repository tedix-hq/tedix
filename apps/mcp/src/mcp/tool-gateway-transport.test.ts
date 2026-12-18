import { describe, expect, it, vi } from "vite-plus/test";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import type {
	ToolExecutionContext,
	ToolGatewayRouteState,
} from "./handler-types";
import { TOOL_GATEWAY_READ_TIMEOUT_MS } from "./tool-gateway";
type UpstreamReply =
	| {
			ok: true;
			era: string;
			result: { content: { type: string; text: string }[]; isError?: boolean };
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
import { gatewayChangeContext } from "./gateway-call-utils";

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
		["a missing credential", { body: {} }],
		["a refused credential", { body: { error: "gone" }, status: 404 }],
	] as const)("treats %s as a broken gateway", async (_label, secret) => {
		const { ctx } = gatewayContext({ gateway: GATEWAY }, secret);
		const result = await executeMcpTransport({}, ctx, config, {
			fetchConnectionToken: vi.fn(),
		});
		expect(result.status).toBe(502);
		expect(upstreamCall).not.toHaveBeenCalled();
	});

	it.each([
		["a 503 credential read", { body: { error: "down" }, status: 503 }],
		["a thrown credential read", "throw"],
	] as const)("reports %s as unavailable", async (_label, secret) => {
		const { ctx, toolGateway } = gatewayContext({ gateway: GATEWAY }, secret);
		const result = await executeMcpTransport({}, ctx, config, {
			fetchConnectionToken: vi.fn(),
		});
		expect(result.status).toBe(503);
		expect(String((result.data as { error?: string }).error)).toMatch(
			/resolution failed/i,
		);
		expect(upstreamCall).not.toHaveBeenCalled();
		expect(toolGateway.applied).toBeUndefined();
	});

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
		era: "streamable_http_2026_07_28",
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
