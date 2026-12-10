/**
 * MCP Apps `ui/` dialect completeness guard (SEP-1865)
 *
 * `register-widget.ts` hand-rolls the MCP Apps `_meta.ui` payloads the server
 * emits for the MCP-App host profile (tool `_meta.ui` + resource `_meta.ui`).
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
import type { AppTool } from "@tedix/api-contract/schemas/app";
import { describe, expect, it } from "vite-plus/test";
import type { OpenAiWidgetCSP } from "../types";
import {
	buildMcpAppResourceMeta,
	buildResourceUris,
	buildToolMeta,
} from "./register-widget";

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
			"deadbeef",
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
