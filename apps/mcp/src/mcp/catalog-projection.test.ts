import { describe, expect, it } from "vite-plus/test";
import { resolveProvider } from "@cloudflare/codemode";
import { copyCatalogTool } from "./catalog-projection";
import { buildCatalogProvider } from "./codemode-catalog-provider";
import type { AppTool, ServerContext } from "./server-context";
import type { CatalogToolEntry } from "./codemode-catalog-entries";
import * as scopeAuthorization from "./codemode-auth";
import { McpNativeDescriptorSchema } from "@tedix/api-contract/schemas/mcp-native-transport";

function row(): AppTool {
	return {
		id: "row-one",
		toolId: "apps__read_item",
		title: "Read item",
		description: "Read an item",
		inputSchema: { type: "object", properties: {} },
		annotations: { readOnlyHint: true },
		config: {
			transport: "rpc",
			endpoint: "apps/get",
			_aggregateNamespace: "apps",
		},
		enabled: true,
	} as unknown as AppTool;
}
function context(tool: AppTool, scopes: string[] = []): ServerContext {
	return {
		loadedTools: new Map([[tool.toolId, tool]]),
		appSlug: "connect",
		callerIdentity: { authType: "oauth", scopes },
		appMetadata: {
			mcpConfig: { toolScopes: { [tool.toolId]: ["mcp:apps.read"] } },
		},
	} as unknown as ServerContext;
}

describe("catalog projection reuse", () => {
	it("keeps authorization and native eligibility request-local on a warm projection", async () => {
		const source = row();
		const describeTool = async (scopes: string[]) =>
			resolveProvider(
				buildCatalogProvider(
					context(copyCatalogTool(source), scopes),
					undefined,
				),
			).fns.describe!({ callable: "apps.read_item" });
		const [granted, denied] = await Promise.all([
			describeTool(["mcp:apps.read"]),
			describeTool([]),
		]);
		expect(granted).toMatchObject({
			authorized: true,
			native: { authorized: true },
		});
		expect(denied).toMatchObject({
			authorized: false,
			missingScopes: ["mcp:apps.read"],
			native: { authorized: false },
		});
	});
});
