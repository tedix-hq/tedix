/**
 * MCP Apps `ui/` dialect completeness guard (SEP-1865)
 *
 * The widget metadata builders hand-roll the MCP Apps `_meta.ui` payloads the
 * server emits for the MCP-App host profile (tool and resource `_meta.ui`).
 * These bytes go on the wire to hosts that decode them against the
 * `@modelcontextprotocol/ext-apps` contract, so the builders must stay in
 * lock-step with that SDK's `McpUiToolMeta` / `McpUiResourceMeta` shapes and
 * with its canonical MCP-App MIME type.
 *
 * Pin our hand-rolled literals to the SDK exports so an upstream rename or
 * version bump surfaces as a loud test failure instead of silent protocol
 * drift.
 */
import {
	McpUiResourceMetaSchema,
	McpUiToolMetaSchema,
} from "@modelcontextprotocol/ext-apps";
import { InMemoryTransport, McpServer } from "@modelcontextprotocol/server";
import type { AppTool } from "@tedix/api-contract/schemas/app-tools";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import { MCP_RESULT_CACHE_HINT_META_KEY } from "@tedix/mcp-shared/transport-post";
import { describe, expect, it } from "vite-plus/test";
import type { ServerContext } from "../server-context";
import type { OpenAiWidgetCSP } from "../types";
import { registerWidgetTool } from "./register-widget";
import { jsonSchemaToInputSchema, jsonSchemaToOutputSchema } from "./schema";
import { buildMcpAppResourceMeta, buildResourceUris } from "./widget-resource";
import { buildToolMeta } from "./widget-tool-meta";

// =============================================================================
// SAMPLE FIXTURES
// =============================================================================

const WIDGET_DOMAIN = "https://demo-widgets.tedix.dev";

/** A representative widget-bearing tool row as loaded from D1. */
const sampleTool: AppTool = {
	id: "00000000-0000-0000-0000-000000000001",
	toolId: "search_listings",
	toolTypeId: "widget",
	title: "Search Listings",
	description: "Search vehicle listings",
	inputSchema: { type: "object", properties: {} },
	outputSchema: null,
	adapterScope: null,
	resultStrategy: null,
	outputTemplate: null,
	widgetKey: "search-listings",
	widgetRoute: "/search-listings",
	widgetAccessible: true,
	authRequired: false,
	visibility: "public",
	icons: null,
	executionTaskSupport: null,
	annotations: null,
	meta: null,
	invocationStatus: { invoking: "Searching…", invoked: "Found results" },
	fileParams: null,
	widgetDescription: "Interactive listing search widget",
	widgetPrefersBorder: true,
	widgetDomain: WIDGET_DOMAIN,
	config: null,
	schemaDialect: null,
	schemaSource: null,
	schemaSourceRef: null,
	schemaSourceHash: null,
	schemaSyncedAt: null,
	sortOrder: 0,
	enabled: true,
	createdAt: null,
	updatedAt: null,
};

const sampleCsp: OpenAiWidgetCSP = {
	connect_domains: ["https://api.demo.tedix.dev"],
	resource_domains: ["https://cdn.demo.tedix.dev"],
	frame_domains: ["https://embed.demo.tedix.dev"],
	redirect_domains: ["https://demo.tedix.dev"],
};

// =============================================================================
// TESTS
// =============================================================================

describe("register-widget MCP Apps ui/ dialect parity", () => {
	it("buildToolMeta().ui satisfies the ext-apps McpUiToolMeta contract", () => {
		const uris = buildResourceUris(
			"demo",
			sampleTool.widgetRoute ?? "/search-listings",
		);
		const meta = buildToolMeta(sampleTool, uris);

		// Runtime parity: the emitted ui payload must decode cleanly against the
		// SDK schema. A renamed/dropped field would fail the parse.
		const parsed = McpUiToolMetaSchema.parse(meta.ui);

		expect(parsed.resourceUri).toBe(uris.mcpApp);
		expect(parsed.visibility).toEqual(["model", "app"]);

		// Apps-SDK sibling fields still ride alongside on the same _meta object.
		expect(meta["openai/outputTemplate"]).toBe(uris.appsSdk);
		expect(meta["openai/resultCanProduceWidget"]).toBe(true);
	});

	it("fails closed when per-tool MCP Apps permissions are malformed", () => {
		const resourceMeta = buildMcpAppResourceMeta(
			{
				...sampleTool,
				config: {
					mcpAppPermissions: {
						camera: true,
						unknownCapability: {},
					},
				},
			},
			sampleCsp,
			WIDGET_DOMAIN,
		);
		const parsed = McpUiResourceMetaSchema.parse(resourceMeta.ui);

		expect(parsed.permissions).toEqual({});
	});
});

describe("registerWidgetTool over MCP", () => {
	async function connectWidgetTool(
		tool: AppTool,
		result: Record<string, unknown>,
		tasks: boolean,
	) {
		const server = new McpServer({ name: "widget-test", version: "1" });
		await registerWidgetTool({
			server,
			serverCtx: {
				env: {},
				ctx: { waitUntil: () => {} },
				requestMeta: tasks
					? {
							[MCP_CLIENT_CAPABILITIES_META_KEY]: {
								extensions: { [MCP_TASKS_EXTENSION]: {} },
							},
						}
					: undefined,
			} as unknown as ServerContext,
			tool,
			widgetRoute: "/search-listings",
			appContext: {
				id: "app-1",
				slug: "demo",
				name: "Demo",
				defaultWidgetDomain: WIDGET_DOMAIN,
			},
			inputSchema: jsonSchemaToInputSchema(tool.inputSchema, {
				toolId: tool.toolId,
				lenient: false,
			}),
			outputSchema: jsonSchemaToOutputSchema({
				type: "object",
				properties: { listings: { type: "array" } },
				required: ["listings"],
			}),
			handler: async () => result as never,
			buildCsp: async () => sampleCsp,
			fetchHtml: async (_route, _description, hostType) =>
				`<html>${hostType}</html>`,
		});
		const [client, serverTransport] = InMemoryTransport.createLinkedPair();
		const responses = new Map<number, Record<string, unknown>>();
		client.onmessage = (message) => {
			const msg = message as { id?: number };
			if (typeof msg.id === "number") responses.set(msg.id, msg);
		};
		await server.connect(serverTransport);
		const request = async (id: number, method: string, params: unknown) => {
			await client.send({ jsonrpc: "2.0", id, method, params } as never);
			for (let i = 0; i < 50 && !responses.has(id); i++)
				await new Promise((resolve) => setImmediate(resolve));
			return responses.get(id) as {
				result?: Record<string, unknown>;
				error?: unknown;
			};
		};
		await request(1, "initialize", {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "test", version: "1" },
		});
		return request;
	}

	async function callWidgetTool(
		result: Record<string, unknown>,
		tasks: boolean,
	) {
		const request = await connectWidgetTool(sampleTool, result, tasks);
		return request(2, "tools/call", {
			name: sampleTool.toolId,
			arguments: {},
		});
	}

	it.each([
		{ visibility: ["model"], accessible: true, expected: ["model"] },
		{ visibility: ["app"], accessible: true, expected: ["app"] },
		{ visibility: undefined, accessible: false, expected: ["model"] },
		{ visibility: undefined, accessible: null, expected: ["model", "app"] },
	])(
		"lists configured widget visibility $visibility with accessibility $accessible",
		async ({ visibility, accessible, expected }) => {
			const request = await connectWidgetTool(
				{
					...sampleTool,
					widgetAccessible: accessible,
					meta: visibility
						? { ui: { visibility, resourceUri: "ui://other/widget.html" } }
						: null,
				},
				{},
				false,
			);
			const response = await request(2, "tools/list", {});
			expect(response.result?.tools).toMatchObject([
				{
					name: sampleTool.toolId,
					_meta: {
						ui: {
							resourceUri: "ui://widgets/mcp-app/demo/search-listings.html",
							visibility: expected,
						},
						"openai/widgetAccessible": accessible ?? true,
						"openai/outputTemplate":
							"ui://widgets/apps-sdk/demo/search-listings.html",
					},
				},
			]);
		},
	);

	it.each([
		{
			profile: "apps-sdk",
			mimeType: "text/html+skybridge",
			metadata: { "openai/widgetCSP": sampleCsp },
		},
		{
			profile: "mcp-app",
			mimeType: "text/html;profile=mcp-app",
			metadata: { ui: { csp: { connectDomains: sampleCsp.connect_domains } } },
		},
	])(
		"serves the $profile resource with its own HTML and metadata",
		async ({ profile, mimeType, metadata }) => {
			const request = await connectWidgetTool(sampleTool, {}, false);
			const uri = `ui://widgets/${profile}/demo/search-listings.html`;
			const response = await request(2, "resources/read", { uri });
			expect(response.result).toMatchObject({
				contents: [
					{ uri, mimeType, text: `<html>${profile}</html>`, _meta: metadata },
				],
				_meta: {
					[MCP_RESULT_CACHE_HINT_META_KEY]: {
						ttlMs: 3_600_000,
						cacheScope: "public",
					},
				},
			});
		},
	);

	const handle = {
		content: [{ type: "text", text: "Task started" }],
		structuredContent: { taskId: "task-1", status: "working" },
		_meta: { "tedix/genericTask": { taskId: "task-1" } },
	};

	it("passes a task handle through for a caller that negotiated Tasks", async () => {
		const response = await callWidgetTool(handle, true);
		expect(response.result?._meta).toMatchObject({
			"tedix/genericTask": { taskId: "task-1" },
		});
	});

	it("keeps completed-output validation without Tasks", async () => {
		const response = await callWidgetTool(handle, false);
		expect(response.result).toMatchObject({
			isError: true,
			content: [{ text: expect.stringContaining("Output validation error") }],
		});
	});
});
