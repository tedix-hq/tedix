import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { getApiClient, getByDomain, getBySlugWithTools, mountMcp } = vi.hoisted(
	() => {
		const getByDomain = vi.fn();
		const getBySlugWithTools = vi.fn();
		return {
			getByDomain,
			getBySlugWithTools,
			getApiClient: vi.fn(() => ({
				apps: {
					getByDomain,
					getBySlugWithTools,
				},
			})),
			mountMcp: vi.fn(
				async (
					_server: unknown,
					_request: Request,
					options: {
						discover?: { serverInfo?: { name?: string; version?: string } };
					},
				) =>
					new Response(
						JSON.stringify({
							serverInfo: options.discover?.serverInfo,
						}),
						{
							status: 200,
							headers: { "Content-Type": "application/json" },
						},
					),
			),
		};
	},
);

vi.mock("./lib/api-client", () => ({
	getApiClient,
}));

vi.mock("@tedix/mcp-shared/transport", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/mcp-shared/transport")>()),
	mountMcp,
}));

import worker from "./index";

function createExecutionContext() {
	return {
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			promise.catch(() => {});
		}),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

function createEnv() {
	return {
		ENVIRONMENT: "development",
		MCP_URL: "https://mcp.tedix.tech",
		API_URL: "https://api.tedix.tech",
		MCP_UI_URL: "https://mcp-ui.tedix.tech",
		GIT_SHA: "dev",
		DESCOPE_AIH_BASE_URL: "https://api.descope.com",
		DEFAULT_APP_SLUG: "",
		DO_NOT_TRACK: "1",
		API_SERVICE: {
			fetch: vi.fn(),
		},
	} as unknown as CloudflareEnv;
}

describe("base MCP domain routing", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		getByDomain.mockResolvedValue({ app: null });
		getBySlugWithTools.mockResolvedValue({ app: null, tools: [] });
	});

	it.each([undefined, "2025-11-25", "2025-06-18", "1999-01-01"])(
		"passes legacy version %s through the ingress gate",
		async (version) => {
			const response = await worker.fetch(
				new Request("https://missing.mcp.tedix.tech/mcp", {
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						...(version ? { "MCP-Protocol-Version": version } : {}),
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 0,
						method: "initialize",
						params: {
							protocolVersion: "2025-11-25",
							capabilities: {},
							clientInfo: { name: "claude-code", version: "2.1.304" },
						},
					}),
				}),
				createEnv(),
				createExecutionContext(),
			);
			if (version === "1999-01-01") {
				expect(response.status).toBe(400);
				expect(await response.json()).toMatchObject({
					id: 0,
					error: { code: -32022 },
				});
				expect(getApiClient).not.toHaveBeenCalled();
			} else {
				expect(response.status).toBe(404);
				expect(await response.json()).not.toMatchObject({
					error: { code: -32022 },
				});
			}
		},
	);
});
