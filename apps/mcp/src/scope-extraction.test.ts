/** Scope-extraction regression tests for single-message tools/call requests. */

import { describe, expect, it } from "vite-plus/test";
import { extractRequiredScopes } from "./mcp-tool-scopes";
import type { AppTool } from "./mcp/server-context";

const URL_OK = "https://test.local/mcp";

function postRpc(body: unknown): Request {
	return new Request(URL_OK, {
		method: "POST",
		headers: {
			Accept: "application/json, text/event-stream",
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
	});
}

const TOOL_SCOPES = {
	read_listings: ["mcp:read"],
	create_app: ["mcp:write", "platform:admin"],
	delete_app: ["platform:admin"],
};

function tool(overrides: Partial<AppTool>): AppTool {
	return {
		id: "tool-row-id",
		toolId: "apps_list",
		title: "Apps list",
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

describe("extractRequiredScopes — D1 toolScopes mode", () => {
	// Previously asserted `undefined` on the reasoning that the transport rejects
	// arrays before dispatch. That made the gate fail closed by ORDERING rather
	// than by design: `extractRequiredScopes` itself resolved no scopes for an
	// array, so a single-item batch that ever reached it would skip the gate
	// entirely. Resolve the union across entries instead, matching the sibling
	// policy-mode path (`readJsonRpcEnvelope`), which already unwraps batches.
	it("resolves the scope union across a JSON-RPC batch (fail-closed)", async () => {
		const got = await extractRequiredScopes(
			postRpc([
				{
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "delete_app" },
				},
			]),
			TOOL_SCOPES,
		);
		expect(got).toEqual(["platform:admin"]);
	});

	it("requires auth for private direct tools even without explicit toolScopes", async () => {
		const got = await extractRequiredScopes(
			postRpc({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "memory_search", arguments: {} },
			}),
			undefined,
			[tool({ toolId: "memory_search", visibility: "private" })],
			{ authMode: "hybrid" },
		);
		expect(got).toEqual(["mcp:memory.read"]);
	});

	it("gates destructive external-agent governance to mcp:settings, not the broad mcp:observe", async () => {
		for (const name of [
			"end_external_agent_session",
			"retire_abandoned_external_agent_session",
			"revoke_external_agent_mcp_credential",
		]) {
			const got = await extractRequiredScopes(
				postRpc({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: {} },
				}),
				undefined,
				[
					tool({
						toolId: name,
						visibility: "private",
						annotations: { destructiveHint: true },
					}),
				],
				{ authMode: "authenticated" },
			);
			// A tedi holding only the broad mcp:observe (every profile does) can no
			// longer terminate another agent's session or credential.
			expect(got, name).toEqual(["mcp:settings.admin"]);
		}
	});
});
