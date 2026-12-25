import "@tedix/db/test/register-mocked-d1-client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { getApiClient, buildMcpServer } = vi.hoisted(() => {
	const getBySlugWithTools = vi.fn();
	const getBySlugsWithTools = vi.fn();
	return {
		getBySlugWithTools,
		getBySlugsWithTools,
		getApiClient: vi.fn(() => ({
			osTenant: {
				personalAgentSession: vi.fn(async () => ({ status: "not_configured" })),
			},
			apps: { getBySlugWithTools, getBySlugsWithTools },
		})),
		buildMcpServer: vi.fn(async (_input: unknown) => ({}) as unknown),
	};
});

vi.mock("./lib/api-client", () => ({ getApiClient }));
vi.mock("./mcp/server-factory", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./mcp/server-factory")>();
	return { ...actual, buildMcpServer };
});
vi.mock("@tedix/mcp-shared/transport", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("@tedix/mcp-shared/transport")>();
	return {
		...actual,
		mountMcp: vi.fn(async () => new Response("{}", { status: 200 })),
	};
});

import worker from "./index";

function createExecutionContext() {
	return {
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			promise.catch(() => {});
		}),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

function createEnv(overrides: Record<string, unknown> = {}) {
	return {
		ENVIRONMENT: "development",
		MCP_URL: "https://mcp.tedix.tech",
		API_URL: "https://api.tedix.tech",
		MCP_UI_URL: "https://mcp-ui.tedix.tech",
		GIT_SHA: "dev",
		DESCOPE_AIH_BASE_URL: "https://api.descope.com",
		DEFAULT_APP_SLUG: "",
		DO_NOT_TRACK: "1",
		API_SERVICE: { fetch: vi.fn() },
		...overrides,
	} as unknown as CloudflareEnv;
}

function purgeRequest(headers: Record<string, string> = {}) {
	return new Request(
		"https://mcp.tedix.tech/__internal/purge-aggregate-cache",
		{
			method: "POST",
			headers: { "Content-Type": "application/json", ...headers },
			body: JSON.stringify({ reason: "test" }),
		},
	);
}

describe("purge-aggregate-cache", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});
	it("rejects callers that are not service bindings", async () => {
		// Same gate as purge-discovery-cache: a public caller must never be able
		// to force global cold rebuilds (that is a cheap DoS on the ~6s fan-out).
		const response = await worker.fetch(
			purgeRequest(),
			createEnv(),
			createExecutionContext(),
		);
		expect(response.status).toBe(403);
	});
});
