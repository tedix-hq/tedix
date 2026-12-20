import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	getByDomain: vi.fn(),
	resolveAppBySlug: vi.fn(),
	handleMcpRequest: vi.fn(),
	workspaceLookupStatus: vi.fn<() => Promise<number>>(),
	handlePreviewRequest: vi.fn(async () => new Response("preview")),
}));

vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({ apps: { getByDomain: mocks.getByDomain } }),
}));
vi.mock("./resolution", () => ({
	resolveAppBySlug: mocks.resolveAppBySlug,
	resolveAppFromHostname: vi.fn(),
}));
vi.mock("./mcp-request", () => ({ handleMcpRequest: mocks.handleMcpRequest }));
vi.mock("./preview", () => ({
	handlePreviewRequest: mocks.handlePreviewRequest,
}));
vi.mock("./mcp-access", () => ({ enforceMcpAccess: async () => null }));
vi.mock("./mcp-origin", () => ({ validateMcpOrigin: () => null }));
vi.mock("./middleware/rate-limit", () => ({
	checkMcpRequestRateLimit: async () => ({ allowed: true }),
	mcpRateLimitResponse: vi.fn(),
}));
vi.mock("./mcp/security-decision", () => ({
	recordMcpAccessDenial: vi.fn(),
	recordProtocolDenialIfPresent: ({ response }: { response: Response }) =>
		response,
}));
vi.mock("./workspace-route-access", async (importOriginal) => ({
	...(await importOriginal<typeof import("./workspace-route-access")>()),
	apiWorkspaceLookup: () => async () => mocks.workspaceLookupStatus(),
}));
vi.mock("./public-routes", () => ({
	honoApp: { fetch: async () => new Response("hono", { status: 418 }) },
}));

import { MCP_REQUEST_BODY_MAX_BYTES } from "@tedix/api-contract/utils/os-output-limits";
import { routeByHostname } from "./hostname-routing";

const app = { id: "app-1", slug: "custom" };

function route(
	env: Record<string, unknown> = {},
	path = "/mcp",
	authOverrides: Record<string, unknown> = {},
) {
	const request = new Request(`https://mcp.example.com${path}`, {
		method: "POST",
	});
	return routeByHostname({
		auth: {
			request,
			hostnameInfo: { type: "base_domain" },
			isMcpPath: true,
			logAuthAccessTiming: vi.fn(),
			...authOverrides,
		} as never,
		url: new URL(request.url),
		hostname: "mcp.example.com",
		clientIp: "127.0.0.1",
		isDev: false,
		env: { API_SERVICE: {}, ...env } as never,
		ctx: {} as never,
		phaseTimings: { measure: (_: string, fn: () => unknown) => fn() } as never,
		traffic: {},
	});
}

describe("base-domain custom domain routing", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getByDomain.mockResolvedValue({ app });
		mocks.resolveAppBySlug.mockResolvedValue({ app, metadata: {}, tools: [] });
	});

	it("answers a throwing MCP handler with 5xx, not the fallback paths", async () => {
		mocks.handleMcpRequest.mockRejectedValue(new Error("boom"));
		const response = await route({ DEFAULT_APP_SLUG: "fallback" });
		expect(response.status).toBe(503);
		expect(mocks.resolveAppBySlug).toHaveBeenCalledTimes(1);
		expect(mocks.resolveAppBySlug).not.toHaveBeenCalledWith(
			"fallback",
			expect.anything(),
			expect.anything(),
		);
		expect(mocks.handleMcpRequest).toHaveBeenCalledTimes(1);
	});

	it("still falls through to subdomain-required when the lookup finds no app", async () => {
		mocks.getByDomain.mockResolvedValue({ app: null });
		const response = await route();
		expect(response.status).toBe(400);
		expect(mocks.handleMcpRequest).not.toHaveBeenCalled();
	});

	it("answers a malformed percent-encoded workspace id with 404, not a 500", async () => {
		const response = await route(
			{ WORKSPACE_RUNTIME: { fetch: vi.fn() } },
			"/mcp/workspaces/%E0",
			{
				hostnameInfo: { type: "subdomain", appSlug: "custom" },
				earlyResolvedApp: {
					app: { ...app, organizationId: "org-1" },
					metadata: {},
					tools: [],
				},
			},
		);
		expect(response.status).toBe(404);
		expect(await response.json()).toEqual({
			error: "workspace_route_not_found",
		});
	});
});

it("refuses the widget preview outside development without running a tool", async () => {
	const response = await route({}, "/_preview?tool=show_card&args=%7B%7D", {
		isMcpPath: false,
		hostnameInfo: { type: "subdomain", appSlug: "custom" },
		earlyResolvedApp: {
			app: {
				...app,
				organizationId: "org-1",
				metadata: { mcpConfig: { authMode: "authenticated" } },
			},
			metadata: {},
			tools: [],
		},
	});
	expect(response.status).toBe(404);
	expect(mocks.handlePreviewRequest).not.toHaveBeenCalled();
});

describe("workspace MCP route", () => {
	beforeEach(() => {
		mocks.workspaceLookupStatus.mockReset().mockResolvedValue(200);
	});

	function routeWorkspace(body: string) {
		const request = new Request(
			"https://custom.mcp.example.com/mcp/workspaces/ws-1",
			{
				method: "POST",
				headers: {
					Authorization: "Bearer test-token",
					"x-tedix-auth-type": "oauth",
					"x-tedix-auth-user-id": "user-1",
					"x-tedix-auth-scopes": "mcp:apps.read",
				},
				body,
			},
		);
		const workspaceRuntime = {
			fetch: vi.fn(async (_request: Request) => new Response("forwarded")),
		};
		const response = routeByHostname({
			auth: {
				request,
				hostnameInfo: { type: "subdomain", appSlug: "custom" },
				earlyResolvedApp: {
					app: {
						...app,
						organizationId: "org-1",
						metadata: { mcpConfig: { bindHumanToTedi: false } },
					},
					metadata: {},
					tools: [],
				},
				isMcpPath: true,
				logAuthAccessTiming: vi.fn(),
			} as never,
			url: new URL(request.url),
			hostname: "custom.mcp.example.com",
			clientIp: "127.0.0.1",
			isDev: false,
			env: { API_SERVICE: {}, WORKSPACE_RUNTIME: workspaceRuntime } as never,
			ctx: {} as never,
			phaseTimings: {
				measure: (_: string, fn: () => unknown) => fn(),
			} as never,
			traffic: {},
		});
		return { response, workspaceRuntime };
	}

	it("challenges the bearer when the workspace lookup returns 401", async () => {
		mocks.workspaceLookupStatus.mockResolvedValue(401);
		const { response, workspaceRuntime } = routeWorkspace('{"jsonrpc":"2.0"}');

		const res = await response;
		expect(res.status).toBe(401);
		expect(res.headers.get("WWW-Authenticate")).toBe(
			'Bearer resource_metadata="https://custom.mcp.example.com/.well-known/oauth-protected-resource", error="invalid_token"',
		);
		expect(workspaceRuntime.fetch).not.toHaveBeenCalled();
	});

	it("answers a body over 4 MiB with 413 and never calls the workspace runtime", async () => {
		const { response, workspaceRuntime } = routeWorkspace(
			"x".repeat(MCP_REQUEST_BODY_MAX_BYTES + 1),
		);
		const res = await response;
		expect(res.status).toBe(413);
		expect(await res.json()).toMatchObject({
			jsonrpc: "2.0",
			error: { code: -32_000 },
		});
		expect(workspaceRuntime.fetch).not.toHaveBeenCalled();
	});

	it("forwards a body within the cap with the verified workspace identity", async () => {
		const { response, workspaceRuntime } = routeWorkspace('{"jsonrpc":"2.0"}');
		expect((await response).status).toBe(200);
		expect(workspaceRuntime.fetch).toHaveBeenCalledTimes(1);
		const forwarded = workspaceRuntime.fetch.mock.calls[0]?.[0];
		expect(forwarded?.headers.get("X-Workspace-Org")).toBe("org-1");
		expect(forwarded?.headers.get("X-Workspace-Id")).toBe("ws-1");
		expect(forwarded?.headers.get("X-Workspace-Actor-Id")).toBe("user-1");
		expect(forwarded?.headers.get("X-Workspace-Actor-Kind")).toBe("user");
		expect(forwarded?.headers.get("X-Workspace-Scopes")).toBe("mcp:apps.read");
		expect(forwarded?.headers.has("Authorization")).toBe(false);
		expect(await forwarded?.text()).toBe('{"jsonrpc":"2.0"}');
	});
});
