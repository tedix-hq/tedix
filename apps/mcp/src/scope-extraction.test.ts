import { describe, expect, it } from "vite-plus/test";
import { extractRequiredScopes } from "./mcp-tool-scopes";
import type { AppTool } from "./mcp/server-context";

function postRpc(body: unknown): Request {
	return new Request("https://test.local/mcp", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

function callTool(name: string, id = 1) {
	return { jsonrpc: "2.0", id, method: "tools/call", params: { name } };
}

function privateTool(
	toolId: string,
	annotations: AppTool["annotations"] = null,
): AppTool {
	return {
		id: "tool-row-id",
		toolId,
		title: toolId,
		description: null,
		toolTypeId: "rpc",
		inputSchema: { type: "object", properties: {} },
		outputSchema: null,
		config: null,
		icons: null,
		executionTaskSupport: null,
		annotations,
		meta: null,
		invocationStatus: null,
		fileParams: null,
		adapterScope: null,
		resultStrategy: null,
		outputTemplate: null,
		widgetKey: null,
		widgetRoute: null,
		widgetAccessible: null,
		visibility: "private",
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
	};
}

describe("extractRequiredScopes", () => {
	it("keeps every call's required scope when given a batch", async () => {
		const scopes = await extractRequiredScopes(
			postRpc([callTool("read_listings"), callTool("delete_app", 2)]),
			{ read_listings: ["mcp:apps.read"], delete_app: ["platform:admin"] },
		);
		expect(scopes?.toSorted()).toEqual(["mcp:apps.read", "platform:admin"]);
	});

	it("requires the memory scope for a private read without a scope map", async () => {
		const name = "memory_search";
		const scopes = await extractRequiredScopes(
			postRpc(callTool(name)),
			undefined,
			[privateTool(name)],
			{ authMode: "hybrid" },
		);
		expect(scopes).toEqual(["mcp:memory.read"]);
	});

	it("requires settings admin for destructive external-agent tools", async () => {
		// Each stored tool name has its own override of the observe scope.
		for (const name of [
			"end_external_agent_session",
			"retire_abandoned_external_agent_session",
			"revoke_external_agent_mcp_credential",
		]) {
			const scopes = await extractRequiredScopes(
				postRpc(callTool(name)),
				undefined,
				[privateTool(name, { destructiveHint: true })],
			);
			expect(scopes, name).toEqual(["mcp:settings.admin"]);
		}
	});
});
