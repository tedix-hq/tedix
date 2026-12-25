import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("./lib/api-client", () => ({
	getApiClient: vi.fn(() => ({
		apps: {
			getByDomain: async () => ({ app: null }),
			getBySlugWithTools: async () => ({ app: null, tools: [] }),
		},
	})),
}));

import worker from "./index";
import { getApiClient } from "./lib/api-client";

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

function initialize(version?: string) {
	return worker.fetch(
		new Request(
			`https://missing-${version ?? "headerless"}.mcp.tedix.tech/mcp`,
			{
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
			},
		),
		createEnv(),
		createExecutionContext(),
	);
}

describe("base MCP domain routing", () => {
	beforeEach(() => vi.clearAllMocks());

	it.each([undefined, "2025-06-18"])(
		"routes initialize with protocol header %s to the missing app",
		async (version) => {
			const response = await initialize(version);
			expect(response.status).toBe(404);
			expect(getApiClient).toHaveBeenCalled();
		},
	);

	it("rejects an unsupported protocol before app lookup", async () => {
		const response = await initialize("1999-01-01");
		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({
			id: 0,
			error: { code: -32022 },
		});
		expect(getApiClient).not.toHaveBeenCalled();
	});
});
