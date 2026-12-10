import { describe, expect, it } from "vite-plus/test";

import {
	assertCodeModeInnerToolAuthorized,
	evaluateMcpToolScopeAuthorization,
	resolveCodeModeInnerToolScopes,
} from "./codemode-auth";
import type { AppTool, ServerContext } from "./server-context";
import { tenantProfileCandidateIsBounded } from "./tenant-profile-candidate";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";

function tool(overrides: Partial<AppTool>): AppTool {
	return {
		id: "tool-row-id",
		toolId: "memory_search",
		title: "Memory search",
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

function ctx(
	mcpConfig: Record<string, unknown>,
	scopes: string[] | undefined,
): Pick<ServerContext, "appMetadata" | "callerIdentity"> {
	return {
		appMetadata: { mcpConfig } as ServerContext["appMetadata"],
		callerIdentity: scopes
			? ({
					authType: "oauth",
					scopes,
				} as ServerContext["callerIdentity"])
			: undefined,
	};
}

it("enforces the configured endpoint ceiling on Code Mode calls even with broad scopes", () => {
	const baseContext = ctx({}, [
		"mcp:work.read",
		"mcp:work.write",
		"mcp:apps.admin",
	]);
	const context = {
		...baseContext,
		callerIdentity: {
			...baseContext.callerIdentity!,
			authType: "tedi" as const,
			tediId: "worker",
			mcpEndpoints: ["support/get"],
		},
	};
	expect(
		evaluateMcpToolScopeAuthorization(
			context,
			tool({
				toolId: "get_support_ticket",
				config: { endpoint: "support/get" },
			}),
			"support",
		).authorized,
	).toBe(true);
	expect(() =>
		assertCodeModeInnerToolAuthorized(
			context,
			tool({ toolId: "delete_app", config: { endpoint: "apps/delete" } }),
			"apps",
		),
	).toThrow("configured-endpoint");
});

describe("Code Mode inner-tool authorization", () => {
	it("rejects policy-mode callers that only have the outer code-tool scope", () => {
		const innerTool = tool({ toolId: "memory_search" });

		expect(() =>
			assertCodeModeInnerToolAuthorized(
				ctx({ enforcePolicies: true }, ["mcp:code"]),
				innerTool,
				"memory",
			),
		).toThrow(/mcp:memory\.search/);
	});

	it("requires admin for dangerous tools that only have fallback authorization", () => {
		const innerTool = tool({
			toolId: "app_delete",
			annotations: { destructiveHint: true },
		});

		expect(
			resolveCodeModeInnerToolScopes(innerTool, "apps", {
				toolScopes: { other_tool: ["mcp:content.write"] },
			}),
		).toEqual(["mcp:apps.admin"]);

		expect(() =>
			assertCodeModeInnerToolAuthorized(
				ctx({ toolScopes: { other_tool: ["mcp:content.write"] } }, [
					"mcp:apps.read",
				]),
				innerTool,
				"apps",
			),
		).toThrow(/mcp:apps.admin/);
	});
});

describe("MCP tools/list visibility authorization", () => {
	it("hides scoped tools when the caller is missing the required scope", () => {
		expect(
			isMcpToolVisibleToCaller(
				tool({ toolId: "apps_list" }),
				"apps",
				{ toolScopes: { apps_list: ["mcp:apps.read"] } },
				{ authType: "oauth", scopes: ["mcp:catalog"] },
			),
		).toBe(false);
	});
});

describe("grant tool profile", () => {
	const profiled = (allowedTools: string[] | null) =>
		({
			appMetadata: { mcpConfig: {} } as ServerContext["appMetadata"],
			callerIdentity: {
				authType: "oauth",
				scopes: [
					"mcp:memory.read",
					"mcp:work.read",
					"mcp:work.write",
					"mcp:catalog.read",
					"platform:admin",
				],
				allowedTools,
			} as ServerContext["callerIdentity"],
		}) satisfies Pick<ServerContext, "appMetadata" | "callerIdentity">;
	const memoryRead = tool({ toolId: "memory_search" });

	it("denies a tool the grant did not name and admits the one it did", () => {
		expect(
			evaluateMcpToolScopeAuthorization(
				profiled(["memory_search"]),
				memoryRead,
				"memory",
			).authorized,
		).toBe(true);
		expect(
			evaluateMcpToolScopeAuthorization(
				profiled(["memory_search"]),
				tool({ toolId: "work_update" }),
				"workItems",
			),
		).toMatchObject({
			authorized: false,
			missingScopes: ["grant-tool-profile"],
		});
		// An empty verified profile narrows to nothing rather than opening up.
		expect(
			evaluateMcpToolScopeAuthorization(profiled([]), memoryRead, "memory")
				.authorized,
		).toBe(false);
	});
});
