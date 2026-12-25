import { describe, expect, it, vi } from "vite-plus/test";

const { getApiClient, getBySlugWithTools, mountMcp, buildMcpServer } =
	vi.hoisted(() => {
		const getBySlugWithTools = vi.fn();
		return {
			getBySlugWithTools,
			getApiClient: vi.fn(() => ({
				apps: { getByDomain: vi.fn(), getBySlugWithTools },
				osTenant: {
					personalAgentSession: vi.fn(async () => ({
						status: "not_configured",
					})),
				},
			})),
			mountMcp: async () => Response.json({ ok: true }),
			buildMcpServer: vi.fn(
				async (_app: {
					tools: Array<{
						toolId: string;
						config?: Record<string, unknown> | null;
					}>;
				}) => ({}),
			),
		};
	});

vi.mock("./lib/api-client", () => ({ getApiClient }));
vi.mock("@tedix/mcp-shared/transport", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/mcp-shared/transport")>()),
	mountMcp,
}));
vi.mock("./mcp/server-factory", async (importOriginal) => ({
	...(await importOriginal<typeof import("./mcp/server-factory")>()),
	buildMcpServer,
}));

import worker from "./index";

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
		API_SERVICE: { fetch: vi.fn() },
	} as unknown as CloudflareEnv;
}

function createExecutionContext() {
	return {
		waitUntil: vi.fn((promise: Promise<unknown>) => {
			promise.catch(() => {});
		}),
		passThroughOnException: vi.fn(),
	} as unknown as ExecutionContext;
}

function tool(toolId: string, writeCapability: string | null) {
	return {
		id: `tool-${toolId}`,
		toolId,
		title: toolId,
		description: null,
		toolTypeId: "external",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: { endpoint: `https://upstream.example/${toolId}` },
		enabled: true,
		visibility: "public",
		authRequired: false,
		writeCapability,
	};
}

function appResponse(
	slug: string,
	mcpConfig: Record<string, unknown> | undefined,
	tools: Array<Record<string, unknown>>,
) {
	return {
		app: {
			id: `app-${slug}`,
			slug,
			name: slug,
			domain: null,
			organizationId: `org-${slug}`,
			description: null,
			logoUrl: null,
			customMcpDomain: null,
			openaiChallengeToken: null,
			openaiAppId: null,
			appStoreStatus: null,
			visibility: "public",
			discoveryStatus: null,
			metadata: mcpConfig ? { mcpConfig } : null,
		},
		tools,
		catalogMcp: null,
		catalogResources: [],
		catalogResourceTemplates: [],
		catalogPrompts: [] as Array<Record<string, unknown>>,
	};
}

async function mountedTools(hostSlug: string) {
	buildMcpServer.mockClear();
	await worker.fetch(
		new Request(`https://${hostSlug}.mcp.tedix.tech/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
		}),
		createEnv(),
		createExecutionContext(),
	);
	const mounted = buildMcpServer.mock.lastCall?.[0];
	if (!mounted) throw new Error(`No server mounted for ${hostSlug}`);
	return mounted.tools;
}

async function mountedToolIds(hostSlug: string, prefix = "vendor__") {
	// Platform built-ins are always present; this asserts the aggregated surface.
	return (await mountedTools(hostSlug))
		.map((entry) => entry.toolId)
		.filter((toolId) => toolId.startsWith(prefix))
		.sort();
}

describe("CMS authoring mounts", () => {
	it("stamps the authoring app's own site, ignoring a site or label stored on the entry", async () => {
		const mounts = (...aggregateApps: Record<string, unknown>[]) => ({
			authMode: "public",
			aggregateApps,
		});
		getBySlugWithTools.mockImplementation(async ({ slug }: { slug: string }) =>
			slug === "cms"
				? appResponse("cms", undefined, [tool("content_list", "read")])
				: slug === "cms-short"
					? {
							...appResponse(slug, mounts({ slug: "cms" }), []),
							cmsSite: "long-site-name",
						}
					: appResponse(
							slug,
							mounts(
								{
									slug: "cms-short",
									prefix: "cms_short",
									connectionLabel: "stale",
								},
								{ slug: "cms", prefix: "bare", cmsSite: "forged" },
							),
							[],
						),
		);
		const sites = async (hostSlug: string) =>
			Object.fromEntries(
				(await mountedTools(hostSlug))
					.filter(({ toolId }) => toolId.endsWith("content_list"))
					.map(({ toolId, config }) => [toolId, config?._aggregateCmsSite]),
			);
		expect(await sites("site-gateway")).toEqual({
			cms_short__content_list: "long-site-name",
			bare__content_list: undefined,
		});
		expect(await sites("cms-short")).toEqual({
			cms__content_list: "long-site-name",
		});
	});
});

describe("read-only aggregate mounting", () => {
	it("mounts only the source's read tools when the entry declares readOnly", async () => {
		const source = appResponse("source-app", undefined, [
			tool("read_record", "read"),
			tool("edit_record", "write"),
			tool("delete_record", "destructive"),
			// No recorded capability: unknown is not the same as safe.
			tool("legacy_record", null),
		]);
		getBySlugWithTools.mockImplementation(async ({ slug }: { slug: string }) =>
			slug === "source-app"
				? source
				: appResponse(
						slug,
						{
							authMode: "public",
							aggregateApps: [
								{ slug: "source-app", prefix: "vendor", readOnly: true },
							],
						},
						[],
					),
		);
		expect(await mountedToolIds("gateway-rule")).toEqual([
			"vendor__read_record",
		]);
	});

	it("does not forward a public app caller without a workspace principal", async () => {
		getBySlugWithTools.mockResolvedValue(
			appResponse("workspace-public", { authMode: "public" }, []),
		);
		const bindings = createEnv();
		const forward = vi.fn(
			async () => new Response("must not reach workspace data"),
		);
		bindings.WORKSPACE_RUNTIME = {
			fetch: forward,
			connect: () => {
				throw new Error("Unexpected socket");
			},
		};
		const response = await worker.fetch(
			new Request(
				"https://workspace-public.mcp.tedix.tech/mcp/workspaces/fictional-private",
				{
					method: "POST",
					headers: {
						"Content-Type": "application/json",
						"X-Workspace-Actor-Id": "fictional-owner",
						"X-Workspace-Actor-Kind": "user",
					},
					body: JSON.stringify({
						jsonrpc: "2.0",
						id: 1,
						method: "tools/call",
						params: { name: "read_events" },
					}),
				},
			),
			bindings,
			createExecutionContext(),
		);
		expect(response.status).toBe(404);
		expect(forward).not.toHaveBeenCalled();
	});

	it("keeps staff tools out of every gateway but the platform operator's", async () => {
		const rpc = (toolId: string, endpoint: string) => ({
			...tool(toolId, "write"),
			toolTypeId: "rpc",
			config: { transport: "rpc", endpoint },
		});
		getBySlugWithTools.mockImplementation(async ({ slug }: { slug: string }) =>
			slug === "tedix"
				? appResponse("tedix", undefined, [
						rpc("use_usage_reset", "billing/useUsageReset"),
						rpc("grant_usage_reset", "billing/grantUsageReset"),
					])
				: appResponse(slug, { authMode: "public" }, []),
		);
		expect(await mountedToolIds("acme-unified", "tedix__")).toEqual([
			"tedix__use_usage_reset",
		]);
		expect(await mountedToolIds("tedix-unified", "tedix__")).toEqual([
			"tedix__grant_usage_reset",
			"tedix__use_usage_reset",
		]);
	});
});
