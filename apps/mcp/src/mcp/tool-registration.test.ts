import { describe, expect, it } from "vite-plus/test";
import { clientSupportsTasks } from "@tedix/mcp-shared/tasks";
import { evaluateMcpToolScopeAuthorization } from "./codemode-auth";
import { enforceMcpAccess } from "../mcp-access";
import { buildHomeSurfaceTools } from "./home-surface-tools";
import type { AppTool, ServerContext } from "./server-context";
import { enforceNativeToolScopeGate } from "./tool-registration-policy";
import { resolveToolRequestMeta } from "./tool-registration";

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
	async function check(
		options: {
			slug?: string;
			hostname?: string;
			enabled?: boolean;
			selection?: typeof selection | null;
		} = {},
	) {
		return enforceMcpAccess({
			request: new Request("https://connect.mcp.tedix.dev/mcp", {
				headers: { "x-tedix-auth-type": "oauth" },
			}),
			hostname: options.hostname ?? "connect.mcp.tedix.dev",
			resolvedApp: {
				app: { slug: options.slug ?? "connect", organizationId: "app-owner" },
				metadata: {
					mcpConfig: {
						authMode: "authenticated",
						multiOrgConsent: options.enabled ?? true,
					},
				},
				tools: [],
			} as unknown as Parameters<typeof enforceMcpAccess>[0]["resolvedApp"],
			env: {} as CloudflareEnv,
			oauthJwtPayload: { dct: "org_unrelated_active" },
			multiOrgSelection: options.selection,
			isDev: false,
		});
	}
	it("uses a live verified selection despite an unrelated active browser tenant", async () => {
		expect(await check({ selection })).toBeNull();
	});
});

/**
 * Minimal server context: appMetadata is null (no mcpConfig) so the home
 * namespace fallback resolves targeted lifecycle writes to `mcp:messaging` —
 * the same seam the Code Mode path uses.
 */
function ctx(
	caller: { authType: string; scopes?: string[] } | undefined,
): Pick<ServerContext, "appMetadata" | "callerIdentity"> {
	return {
		appMetadata: null,
		callerIdentity: caller as ServerContext["callerIdentity"],
	};
}

/** A plain (non-home) tool, used to prove the gate is scoped to home__* only. */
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

function structured(result: CallToolResultLike): Record<string, unknown> {
	return (result?.structuredContent ?? {}) as Record<string, unknown>;
}

type CallToolResultLike = ReturnType<typeof enforceNativeToolScopeGate>;

const SINGLE_WRITES = [
	"home__create_work_item",
	"home__update_work_item",
	"home__accept_work_item",
	"home__complete_work_item",
	"home__cancel_work_item",
] as const;
const WORK_SCOPE_BY_TOOL: Record<(typeof SINGLE_WRITES)[number], string> = {
	home__create_work_item: "mcp:work.write",
	home__update_work_item: "mcp:work.write",
	home__accept_work_item: "mcp:work.admin",
	home__complete_work_item: "mcp:work.write",
	home__cancel_work_item: "mcp:work.write",
};

describe("native tools/call scope gate (home__* + aggregate) — enforceNativeToolScopeGate", () => {
	it("(a) denies callers missing the exact Work capability", () => {
		for (const id of SINGLE_WRITES) {
			const tool = byId.get(id)!;
			const scope = WORK_SCOPE_BY_TOOL[id];

			// Unauthenticated → fail-closed.
			const anon = enforceNativeToolScopeGate(ctx(undefined), tool);
			expect(anon?.isError, id).toBe(true);
			expect(structured(anon), id).toMatchObject({
				error: "authentication_required",
				required_scopes: [scope],
				hint: "Sign in to this MCP server from your client and retry.",
			});

			// Authenticated but only an unrelated read scope → still denied.
			const unrelated = enforceNativeToolScopeGate(
				ctx({ authType: "oauth", scopes: ["mcp:observe"] }),
				tool,
			);
			expect(unrelated?.isError, id).toBe(true);
			expect(structured(unrelated).error, id).toBe("insufficient_scope");
			expect(structured(unrelated).missing_scopes, id).toEqual([scope]);
		}
	});

	it("(d) gates aggregate-namespace tools, which gate 1 cannot resolve", () => {
		// Regression: aggregate tools are appended to `cachedData.tools` after
		// `enforceMcpAccess` has resolved scopes, and its unknown-name fallback is
		// an exact `toolScopes[toolName]` lookup that a prefixed name like
		// `cto__delete_app` never matches — so `requiredScopes` came back
		// undefined and the whole scope block was skipped. Gate 2 then returned
		// null for anything that was not `meta.source === "homeSurface"`, leaving
		// these tools with no scope gate on native dispatch.
		const aggregateTool = plainTool({
			toolId: "cto__delete_app",
			meta: { source: "aggregateTedis", tediSlug: "cto" },
			config: { _aggregateNamespace: "app_config", endpoint: "appConfig/x" },
		});

		// Unauthenticated → fail-closed.
		const anon = enforceNativeToolScopeGate(ctx(undefined), aggregateTool);
		expect(anon?.isError).toBe(true);
		expect(structured(anon).error).toBe("authentication_required");

		// Authenticated with an unrelated scope → still denied. The required
		// capability is resolved from the aggregate namespace (`app_config` →
		// `mcp:settings.admin`), exactly as Code Mode resolves it.
		const unrelated = enforceNativeToolScopeGate(
			ctx({ authType: "oauth", scopes: ["mcp:observe.read"] }),
			aggregateTool,
		);
		expect(unrelated?.isError).toBe(true);
		expect(structured(unrelated).error).toBe("insufficient_scope");

		// The denial is machine-readable for SEP-2350 scope-union step-up.
		expect(
			(unrelated?._meta as Record<string, unknown> | undefined)?.[
				"mcp/www_authenticate"
			],
		).toBeDefined();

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

	it("(e) fails closed — not 500 — when an aggregate tool has no capability mapping", () => {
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
		expect(result?.isError).toBe(true);
		expect(structured(result).error).toBe("scope_mapping_missing");
	});
});
