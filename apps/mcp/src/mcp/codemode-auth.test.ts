import { describe, expect, it } from "vite-plus/test";

import {
	assertCodeModeInnerToolAuthorized,
	evaluateMcpToolScopeAuthorization,
} from "./codemode-auth";
import type { ServerContext } from "./server-context";
import { isMcpToolVisibleToCaller } from "@tedix/mcp-shared/auth/tool-scopes";

const memoryRead = { toolId: "memory_search", toolTypeId: "rpc" };

function ctx(
	mcpConfig: Record<string, unknown>,
	scopes: string[],
): Pick<ServerContext, "appMetadata" | "callerIdentity"> {
	return {
		appMetadata: { mcpConfig } as ServerContext["appMetadata"],
		callerIdentity: {
			authType: "oauth",
			scopes,
		} as ServerContext["callerIdentity"],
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
			{
				toolId: "get_support_ticket",
				toolTypeId: "rpc",
				config: { endpoint: "support/get" },
			},
			"support",
		).authorized,
	).toBe(true);
	expect(() =>
		assertCodeModeInnerToolAuthorized(
			context,
			{
				toolId: "delete_app",
				toolTypeId: "rpc",
				config: { endpoint: "apps/delete" },
			},
			"apps",
		),
	).toThrow(
		expect.objectContaining({ missingScopes: ["configured-endpoint"] }),
	);
});

it("requires content read for external agents inspecting mounted Docs build history", () => {
	const tool = {
		toolId: "docs_tenant__list_docs_builds",
		toolTypeId: "mcp",
		config: {
			transport: "mcp",
			mcpToolName: "list_docs_builds",
			_aggregateNamespace: "docs_tenant",
		},
	};
	const check = (scopes: string[]) =>
		evaluateMcpToolScopeAuthorization(
			{
				...ctx({}, scopes),
				callerIdentity: { authType: "external_agent", scopes },
			},
			tool,
			"docs_tenant",
		);
	expect(check(["mcp:work.read"])).toMatchObject({
		authorized: false,
		missingScopes: ["mcp:content.read"],
	});
	expect(check(["mcp:content.read"]).authorized).toBe(true);
});

describe("Code Mode inner-tool authorization", () => {
	it("rejects policy-mode callers that only have the outer code-tool scope", () => {
		expect(() =>
			assertCodeModeInnerToolAuthorized(
				ctx({ enforcePolicies: true }, ["mcp:code"]),
				memoryRead,
				"memory",
			),
		).toThrow(
			expect.objectContaining({ missingScopes: ["mcp:memory.search"] }),
		);
	});

	it("requires admin for dangerous tools that only have fallback authorization", () => {
		expect(() =>
			assertCodeModeInnerToolAuthorized(
				ctx({ toolScopes: { other_tool: ["mcp:content.write"] } }, [
					"mcp:apps.read",
				]),
				{
					toolId: "app_delete",
					toolTypeId: "rpc",
					annotations: { destructiveHint: true },
				},
				"apps",
			),
		).toThrow(expect.objectContaining({ requiredScopes: ["mcp:apps.admin"] }));
	});
});

describe("MCP tools/list visibility authorization", () => {
	it("hides scoped tools when the caller is missing the required scope", () => {
		expect(
			isMcpToolVisibleToCaller(
				{ toolId: "apps_list", toolTypeId: "rpc" },
				"apps",
				{ toolScopes: { apps_list: ["mcp:apps.read"] } },
				{ authType: "oauth", scopes: ["mcp:catalog"] },
			),
		).toBe(false);
	});
});

describe("grant tool profile", () => {
	const profiled = (allowedTools: string[]) =>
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
				{ toolId: "work_update", toolTypeId: "rpc" },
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
