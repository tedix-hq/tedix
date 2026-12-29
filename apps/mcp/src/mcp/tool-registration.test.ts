import { describe, expect, it } from "vite-plus/test";
import { enforceMcpAccess } from "../mcp-access";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import type { AppTool, ServerContext } from "./server-context";
import { enforceNativeToolScopeGate } from "./tool-registration-policy";
import { matchesPublicCatalogRead } from "./tool-registration";

it("refuses stale, shadowed and account-backed public Chat reads", () => {
	const config = {
		transport: "mcp",
		_sourceAppId: "base",
		_sourceVisibility: "public",
	};
	const tool = plainTool({ config, writeCapability: "read" });
	const expected = {
		rowId: tool.id,
		sourceAppId: "base",
		updatedAt: tool.updatedAt,
	};
	expect(matchesPublicCatalogRead(tool, expected)).toBe(true);
	for (const change of [
		{ id: "shadow" },
		{ updatedAt: "newer" },
		{ writeCapability: null },
		{ config: { ...config, auth: { type: "connection" } } },
		{ config: { ...config, _sourceAppId: "other" } },
	])
		expect(matchesPublicCatalogRead({ ...tool, ...change }, expected)).toBe(
			false,
		);
});

const HOME_TOOLS = buildHomeSurfaceTools();
const byId = new Map(HOME_TOOLS.map((tool) => [tool.toolId, tool]));

describe("delegated direct HTTP tools/call", () => {
	it("rejects an innocuous D1 alias backed by workItems/complete", async () => {
		const request = new Request("https://tedix-unified.mcp.tedix.dev/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"x-tedix-auth-type": "tedi",
				"x-tedix-auth-credential-mode": "delegated-mcp",
				"x-tedix-auth-scopes": "mcp:apps.write",
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "finish_task", arguments: {} },
			}),
		});
		const decision = await enforceMcpAccess({
			request,
			hostname: "tedix-unified.mcp.tedix.dev",
			resolvedApp: {
				app: { slug: "tedix-unified", organizationId: "org-1" },
				metadata: {
					mcpConfig: {
						authMode: "authenticated",
						toolScopes: { finish_task: ["mcp:apps.write"] },
					},
				},
				tools: [
					plainTool({
						toolId: "finish_task",
						config: { endpoint: "workItems/complete" },
					}),
				],
			} as unknown as Parameters<typeof enforceMcpAccess>[0]["resolvedApp"],
			env: {} as CloudflareEnv,
			oauthJwtPayload: null,
			isDev: false,
		});
		expect(decision?.response.status).toBe(403);
		expect(await decision?.response.json()).toMatchObject({
			error: "delegated_work_tool_denied",
		});
	});
});

describe("verified Connect tenant authority", () => {
	const selection = {
		organizations: [
			{
				organizationId: "selected-org",
				descopeTenantId: "org_selected",
				gatewaySlug: "selected",
			},
		],
	};
	it("uses a live verified selection despite an unrelated active browser tenant", async () => {
		const decision = await enforceMcpAccess({
			request: new Request("https://connect.mcp.tedix.dev/mcp", {
				headers: { "x-tedix-auth-type": "oauth" },
			}),
			hostname: "connect.mcp.tedix.dev",
			resolvedApp: {
				app: { slug: "connect", organizationId: "app-owner" },
				metadata: {
					mcpConfig: {
						authMode: "authenticated",
						multiOrgConsent: true,
					},
				},
				tools: [],
			} as unknown as Parameters<typeof enforceMcpAccess>[0]["resolvedApp"],
			env: {} as CloudflareEnv,
			oauthJwtPayload: { dct: "org_unrelated_active" },
			multiOrgSelection: selection,
			isDev: false,
		});
		expect(decision).toBeNull();
	});
});

function ctx(
	caller: { authType: string; scopes?: string[] } | undefined,
): Pick<ServerContext, "appMetadata" | "callerIdentity"> {
	return {
		appMetadata: null,
		callerIdentity: caller as ServerContext["callerIdentity"],
	};
}

function plainTool(overrides: Partial<AppTool>): AppTool {
	return {
		id: "tool-row-id",
		toolId: "search_listings",
		title: "Search listings",
		description: null,
		toolTypeId: "rpc",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: null,
		icons: null,
		executionTaskSupport: null,
		annotations: null,
		meta: null,
		invocationStatus: null,
		fileParams: null,
		adapterScope: null,
		resultStrategy: null,
		outputTemplate: null,
		widgetKey: null,
		widgetRoute: null,
		widgetAccessible: null,
		visibility: null,
		widgetDescription: null,
		widgetPrefersBorder: null,
		widgetDomain: null,
		schemaDialect: null,
		schemaSource: null,
		schemaSourceRef: null,
		schemaSourceHash: null,
		schemaSyncedAt: null,
		sortOrder: null,
		enabled: true,
		createdAt: null,
		updatedAt: null,
		...overrides,
	};
}

const WORK_SCOPE_BY_TOOL = {
	home__create_work_item: "mcp:work.write",
	home__update_work_item: "mcp:work.write",
	home__accept_work_item: "mcp:work.admin",
	home__complete_work_item: "mcp:work.write",
	home__cancel_work_item: "mcp:work.write",
};

describe("native tools/call scope gate", () => {
	it("requires sign-in to complete Work", () => {
		const denial = enforceNativeToolScopeGate(
			ctx(undefined),
			byId.get("home__complete_work_item")!,
		);
		expect(denial).toMatchObject({
			isError: true,
			structuredContent: {
				error: "authentication_required",
				required_scopes: ["mcp:work.write"],
			},
		});
	});

	it("denies callers missing the exact Work capability", () => {
		for (const [id, scope] of Object.entries(WORK_SCOPE_BY_TOOL)) {
			const unrelated = enforceNativeToolScopeGate(
				ctx({ authType: "oauth", scopes: ["mcp:observe"] }),
				byId.get(id)!,
			);
			expect(unrelated, id).toMatchObject({
				isError: true,
				structuredContent: {
					error: "insufficient_scope",
					missing_scopes: [scope],
				},
			});
		}
	});

	it("gates aggregate-namespace tools added after the request-level check", () => {
		const aggregateTool = plainTool({
			toolId: "cto__delete_app",
			meta: { source: "aggregateTedis", tediSlug: "cto" },
			config: { _aggregateNamespace: "app_config", endpoint: "appConfig/x" },
		});

		const anon = enforceNativeToolScopeGate(ctx(undefined), aggregateTool);
		expect(anon).toMatchObject({
			isError: true,
			structuredContent: { error: "authentication_required" },
		});

		const unrelated = enforceNativeToolScopeGate(
			ctx({ authType: "oauth", scopes: ["mcp:observe.read"] }),
			aggregateTool,
		);
		expect(unrelated).toMatchObject({
			isError: true,
			structuredContent: { error: "insufficient_scope" },
			_meta: { "mcp/www_authenticate": expect.anything() },
		});

		// Holding the capability proceeds.
		expect(
			enforceNativeToolScopeGate(
				ctx({ authType: "oauth", scopes: ["mcp:settings.admin"] }),
				aggregateTool,
			),
		).toBeNull();

		// A trusted service caller bypasses, as everywhere else.
		expect(
			enforceNativeToolScopeGate(ctx({ authType: "service" }), aggregateTool),
		).toBeNull();
	});

	it("fails closed when an aggregate tool has no capability mapping", () => {
		// `resolveMcpToolRequiredScopes` throws for an unmapped tool. Surface it as
		// a `scope_mapping_missing` denial rather than letting it escape as a 500,
		// mirroring the Code Mode path, which already denies these same tools.
		const result = enforceNativeToolScopeGate(
			ctx({ authType: "oauth", scopes: ["mcp:apps.admin"] }),
			plainTool({
				toolId: "cto__ping",
				config: { _aggregateNamespace: "cto" },
				writeCapability: null,
				annotations: null,
			}),
		);
		expect(result).toMatchObject({
			isError: true,
			structuredContent: { error: "scope_mapping_missing" },
		});
	});
});
