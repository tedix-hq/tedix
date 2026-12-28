import { normalizeMcpInputSchema } from "@tedix/api-contract/utils/normalize-tool-schema";
import { describe, expect, it } from "vite-plus/test";
import { inferCatalogConnectionScope } from "./app-mcp-config";
import {
	isExternalCatalogLogoUrl,
	isTedixCatalogAssetUrl,
} from "./catalog-assets";
import { mergeRichContent } from "./catalog-content";
import { ownsCatalogMcpTool } from "./mcp-tool-source";
import {
	inferExternalToolAnnotations,
	inferExternalToolOutputSchema,
	mcpToolOutputSchema,
	normalizeToolIcons,
	splitToolAnnotations,
} from "./tool-metadata";
import {
	isTedixHostedMcpEndpoint,
	shouldProjectCatalogToolsFromBaseApp,
} from "./tool-source-policy";

describe("catalog asset URLs", () => {
	const assetBaseUrl = "https://assets.example/catalog-assets";
	const hostedAsset = `${assetBaseUrl}/app_catalog/logo.png`;
	const externalAsset =
		"https://other.example/catalog-assets/app_catalog/logo.png";

	it("requires the configured origin and catalog path", () => {
		expect(isTedixCatalogAssetUrl(hostedAsset, assetBaseUrl)).toBe(true);
		const bucketBase = "https://pub-example.r2.dev";
		expect(
			isTedixCatalogAssetUrl(`${bucketBase}/app_catalog/logo.png`, bucketBase),
		).toBe(true);
		expect(isTedixCatalogAssetUrl(externalAsset, assetBaseUrl)).toBe(false);
		expect(
			isTedixCatalogAssetUrl(
				`${assetBaseUrl}/?path=/app_catalog/logo.png`,
				assetBaseUrl,
			),
		).toBe(false);
		expect(isTedixCatalogAssetUrl("/app_catalog/logo.png", assetBaseUrl)).toBe(
			false,
		);
	});

	it("keeps the stored screenshot unless the incoming screenshot is hosted", () => {
		const existing = { screenshotUrl: "https://source.example/logo.png" };
		expect(
			mergeRichContent(existing, { screenshotUrl: externalAsset }, assetBaseUrl)
				?.screenshotUrl,
		).toBe(existing.screenshotUrl);
		expect(
			mergeRichContent(existing, { screenshotUrl: hostedAsset }, assetBaseUrl)
				?.screenshotUrl,
		).toBe(hostedAsset);
	});

	it("preserves external web logos as repair candidates, excluding hosted assets", () => {
		expect(isExternalCatalogLogoUrl(externalAsset, assetBaseUrl)).toBe(true);
		expect(isExternalCatalogLogoUrl(hostedAsset, assetBaseUrl)).toBe(false);
	});
});

it("prefers the explicit connection scope, then the fallback over OAuth inference", () => {
	const app = { authTypes: ["OAUTH"] } satisfies Parameters<
		typeof inferCatalogConnectionScope
	>[0];
	expect(inferCatalogConnectionScope(app, "user", "tenant")).toBe("user");
	expect(inferCatalogConnectionScope(app, undefined, "tenant")).toBe("tenant");
});

describe("normalizeMcpInputSchema", () => {
	it("fills missing object schema fields", () => {
		expect(normalizeMcpInputSchema({ properties: { q: {} } })).toEqual({
			type: "object",
			properties: { q: {} },
		});
		expect(normalizeMcpInputSchema({ type: "object" })).toEqual({
			type: "object",
			properties: {},
		});
	});

	it("coerces a union root to an object without losing required arguments", () => {
		const properties = { q: { type: "string" } };
		const required = ["q"];
		expect(
			normalizeMcpInputSchema({
				type: ["object", "null"],
				properties,
				required,
			}),
		).toEqual({ type: "object", properties, required });
	});
});

describe("normalizeToolIcons", () => {
	it("keeps valid icons alongside malformed entries", () => {
		const icon = { src: "https://example.test/icon.png" };
		expect(
			normalizeToolIcons([{ src: "" }, { ...icon, theme: "invalid" }, icon]),
		).toEqual([icon]);
	});

	it("returns null when no valid icons remain", () => {
		expect(normalizeToolIcons([{ src: "" }])).toBeNull();
		expect(
			normalizeToolIcons({ src: "https://example.test/icon.png" }),
		).toBeNull();
	});
});

describe("catalog output schemas", () => {
	const openObject = {
		type: "object",
		properties: {},
		additionalProperties: true,
	};

	it("keeps a declared non-object output instead of using the read-only default", () => {
		const schema = { type: "array", items: { type: "string" } };
		expect(mcpToolOutputSchema(schema, { readOnlyHint: true })).toEqual(schema);
	});

	it("falls back to the open-object default for read-only tools", () => {
		expect(mcpToolOutputSchema(undefined, { readOnlyHint: true })).toEqual(
			openObject,
		);
		expect(
			mcpToolOutputSchema({ type: "bogus" }, { readOnlyHint: true }),
		).toEqual(openObject);
		expect(mcpToolOutputSchema(undefined, { readOnlyHint: false })).toBeNull();
	});

	it("returns the open-object default for external transport tools", () => {
		expect(
			inferExternalToolOutputSchema({ transport: "external", method: "post" }),
		).toEqual(openObject);
	});
});

it.each([
	{ method: "get", hints: { readOnlyHint: true, idempotentHint: true } },
	{ method: "POST", hints: { readOnlyHint: false, idempotentHint: false } },
	{ method: "put", hints: { readOnlyHint: false, idempotentHint: true } },
	{
		method: "delete",
		hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
	},
])("infers safety hints for external $method tools", ({ method, hints }) => {
	expect(
		inferExternalToolAnnotations({ transport: "external", method }),
	).toEqual({
		openWorldHint: true,
		destructiveHint: false,
		...hints,
	});
});

describe("ownsCatalogMcpTool", () => {
	type AppToolRow = Parameters<typeof ownsCatalogMcpTool>[0];
	const ownershipFields: Pick<
		AppToolRow,
		"toolId" | "config" | "schemaSourceRef"
	> = {
		toolId: "list_things",
		config: {
			transport: "mcp",
			mcpServerUrl: "https://example.com/mcp",
			mcpToolName: "list_things",
			mcpServerId: "app-1",
		},
		schemaSourceRef: "app-1:list_things",
	};
	const tool = ownershipFields as AppToolRow;

	it("keeps another app from claiming the MCP tool", () => {
		expect(ownsCatalogMcpTool(tool, "app-2")).toBe(false);
	});

	it("requires MCP transport even when the catalog ownership markers match", () => {
		const config = { transport: "external" as const, mcpServerId: "app-1" };
		expect(ownsCatalogMcpTool({ ...tool, config }, "app-1")).toBe(false);
		expect(ownsCatalogMcpTool({ ...tool, config: null }, "app-1")).toBe(false);
	});
});

describe("isTedixHostedMcpEndpoint", () => {
	it("accepts subdomains of the tedix MCP hostnames", () => {
		expect(isTedixHostedMcpEndpoint("https://a.b.mcp.tedix.dev/")).toBe(true);
		expect(isTedixHostedMcpEndpoint("https://X.MCP.TEDIX.TECH/mcp")).toBe(true);
	});

	it.each([
		"https://mcp.tedix.dev",
		"https://mcp.tedix.dev.example.com",
		"https://notmcp.tedix.dev",
		"not a url",
	])("rejects %s as a Tedix-hosted endpoint", (endpoint) => {
		expect(isTedixHostedMcpEndpoint(endpoint)).toBe(false);
	});
});

it("uses the normalized endpoint over the base URL to decide whether to project", () => {
	const app = {
		toolSource: "upstream_mcp" as const,
		baseUrl: "https://x.mcp.tedix.dev/mcp",
		mcpEndpointNormalized: "https://example.com/mcp",
	};
	expect(shouldProjectCatalogToolsFromBaseApp(app)).toBe(false);
	expect(
		shouldProjectCatalogToolsFromBaseApp({
			...app,
			mcpEndpointNormalized: null,
		}),
	).toBe(true);
	expect(
		shouldProjectCatalogToolsFromBaseApp({
			...app,
			mcpEndpointNormalized: null,
			baseUrl: null,
		}),
	).toBe(false);
});

it("keeps incorrectly typed safety hints out of the catalog annotations", () => {
	expect(
		splitToolAnnotations({ readOnlyHint: "yes", idempotentHint: true }),
	).toEqual({
		annotations: { idempotentHint: true },
		extras: { readOnlyHint: "yes" },
	});
});
