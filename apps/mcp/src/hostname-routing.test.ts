import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	getByDomain: vi.fn(),
	resolveAppBySlug: vi.fn(),
	handleMcpRequest: vi.fn(),
}));

vi.mock("./lib/api-client", () => ({
	getApiClient: () => ({ apps: { getByDomain: mocks.getByDomain } }),
}));
vi.mock("./resolution", () => ({
	resolveAppBySlug: mocks.resolveAppBySlug,
	resolveAppFromHostname: vi.fn(),
}));
vi.mock("./mcp-request", () => ({ handleMcpRequest: mocks.handleMcpRequest }));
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
vi.mock("./public-routes", () => ({
	honoApp: { fetch: async () => new Response("hono", { status: 418 }) },
}));

import { routeByHostname } from "./hostname-routing";

const app = { id: "app-1", slug: "custom" };

function route(env: Record<string, unknown> = {}) {
	const request = new Request("https://mcp.example.com/mcp", {
		method: "POST",
	});
	return routeByHostname({
		auth: {
			request,
			hostnameInfo: { type: "base_domain" },
			isMcpPath: true,
			logAuthAccessTiming: vi.fn(),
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
});
