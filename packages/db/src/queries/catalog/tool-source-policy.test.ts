import { describe, expect, it } from "vite-plus/test";
import type { CatalogApp } from "../../schema/catalog";
import { inferCatalogConnectionScope } from "./app-mcp-config";
import {
	inferExternalToolAnnotations,
	inferExternalToolOutputSchema,
	mcpToolOutputSchema,
	normalizeMcpInputSchema,
	normalizeMcpOutputSchema,
	normalizeToolIcons,
	splitToolAnnotations,
	UPSTREAM_TOOL_ANNOTATIONS_META_KEY,
	withUpstreamAnnotationsMeta,
} from "./tool-metadata";
import {
	isExternalCatalogLogoUrl,
	isTedixCatalogAssetUrl,
} from "./catalog-assets";
import {
	isTedixHostedMcpEndpoint,
	shouldProjectCatalogToolsFromBaseApp,
} from "./tool-source-policy";
import { mergeRichContent } from "./catalog-content";
import { ownsCatalogMcpTool } from "./mcp-tool-source";

type AppToolRow = Parameters<typeof ownsCatalogMcpTool>[0];
const appToolRow = (row: {
	toolId: string;
	config: Record<string, unknown> | null;
	schemaSourceRef: string | null;
}) => row as AppToolRow;

const catalogApp = (authTypes: string[] | null) =>
	({ authTypes }) as Pick<CatalogApp, "authTypes">;

describe("catalog asset URLs", () => {
	const assetBaseUrl = "https://assets.example/catalog-assets";
	const hostedAsset = `${assetBaseUrl}/app_catalog/logo.png`;
	const externalAsset = "https://evil.example/app_catalog/tedix.png";

	it("requires the configured origin and catalog path", () => {
		expect(isTedixCatalogAssetUrl(hostedAsset, assetBaseUrl)).toBe(true);
		const bucketBase = "https://pub-example.r2.dev";
		expect(
			isTedixCatalogAssetUrl(`${bucketBase}/app_catalog/logo.png`, bucketBase),
		).toBe(true);
		expect(isTedixCatalogAssetUrl(externalAsset, assetBaseUrl)).toBe(false);
		expect(
			isTedixCatalogAssetUrl(
				`${bucketBase}/app_catalog/logo.png`,
				assetBaseUrl,
			),
		).toBe(false);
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
		expect(isExternalCatalogLogoUrl(externalAsset, assetBaseUrl)).toBe(true);
		expect(isExternalCatalogLogoUrl(hostedAsset, assetBaseUrl)).toBe(false);
	});
});

describe("inferCatalogConnectionScope", () => {
	it("prefers the explicit scope, then the fallback", () => {
		expect(
			inferCatalogConnectionScope(catalogApp(["OAUTH"]), "user", "tenant"),
		).toBe("user");
		expect(
			inferCatalogConnectionScope(catalogApp(["OAUTH"]), undefined, "hybrid"),
		).toBe("hybrid");
	});
});

describe("normalizeMcpInputSchema", () => {
	it("passes an object schema through and fills the defaults", () => {
		expect(
			normalizeMcpInputSchema({
				type: "object",
				properties: { q: { type: "string" } },
				required: ["q"],
			}),
		).toEqual({
			type: "object",
			properties: { q: { type: "string" } },
			required: ["q"],
		});
		expect(normalizeMcpInputSchema({ properties: { q: {} } })).toEqual({
			type: "object",
			properties: { q: {} },
		});
		expect(normalizeMcpInputSchema({ type: "object" })).toEqual({
			type: "object",
			properties: {},
		});
	});

	it("coerces a union type schema with properties into a root object", () => {
		expect(
			normalizeMcpInputSchema({
				type: ["object", "null"],
				properties: { a: { type: "string" } },
			}),
		).toEqual({ type: "object", properties: { a: { type: "string" } } });
	});
});

describe("normalizeMcpOutputSchema", () => {
	it("passes non-object schemas through because outputs may be any JSON", () => {
		const schema = { type: "array", items: { type: "string" } };
		expect(normalizeMcpOutputSchema(schema)).toEqual(schema);
	});
});

describe("normalizeToolIcons", () => {
	it("keeps valid icons alongside malformed entries", () => {
		const icon = { src: "https://example.test/icon.png" };
		expect(
			normalizeToolIcons([1, "x", { ...icon, theme: "invalid" }, icon]),
		).toEqual([icon]);
	});

	it("returns null when no valid icons remain", () => {
		expect(normalizeToolIcons([{ src: "" }])).toBeNull();
		expect(normalizeToolIcons([])).toBeNull();
		expect(
			normalizeToolIcons({ src: "https://example.test/icon.png" }),
		).toBeNull();
	});
});

describe("mcpToolOutputSchema", () => {
	const READ_ONLY_DEFAULT = {
		type: "object",
		properties: {},
		additionalProperties: true,
	};

	it("returns a valid upstream schema as-is", () => {
		const schema = { type: "object", properties: { ok: { type: "boolean" } } };
		expect(mcpToolOutputSchema(schema, { readOnlyHint: true })).toEqual(schema);
	});

	it("falls back to the open-object default for read-only tools", () => {
		expect(mcpToolOutputSchema(undefined, { readOnlyHint: true })).toEqual(
			READ_ONLY_DEFAULT,
		);
		expect(
			mcpToolOutputSchema({ type: "bogus" }, { readOnlyHint: true }),
		).toEqual(READ_ONLY_DEFAULT);
	});
});

describe("inferExternalToolOutputSchema", () => {
	const EXTERNAL_DEFAULT = {
		type: "object",
		properties: {},
		additionalProperties: true,
	};

	it("returns the open-object default for external transport tools", () => {
		expect(inferExternalToolOutputSchema({ transport: "external" })).toEqual(
			EXTERNAL_DEFAULT,
		);
		expect(
			inferExternalToolOutputSchema({ transport: "external", method: "post" }),
		).toEqual(EXTERNAL_DEFAULT);
	});
});

describe("inferExternalToolAnnotations", () => {
	it("maps each HTTP method to its hint set, case-insensitively", () => {
		expect(
			inferExternalToolAnnotations({ transport: "external", method: "get" }),
		).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
		expect(
			inferExternalToolAnnotations({ transport: "external", method: "POST" }),
		).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true,
		});
		expect(
			inferExternalToolAnnotations({ transport: "external", method: "put" }),
		).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
		expect(
			inferExternalToolAnnotations({
				transport: "external",
				method: "delete",
			}),
		).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: true,
		});
	});
});

describe("ownsCatalogMcpTool", () => {
	it("rejects mcp tools owned by another app and non-mcp transports", () => {
		expect(
			ownsCatalogMcpTool(
				appToolRow({
					toolId: "list_things",
					config: { transport: "mcp", mcpServerId: "other-app" },
					schemaSourceRef: "other-app:list_things",
				}),
				"app-1",
			),
		).toBe(false);
		expect(
			ownsCatalogMcpTool(
				appToolRow({
					toolId: "list_things",
					config: { transport: "external", mcpServerId: "app-1" },
					schemaSourceRef: "app-1:list_things",
				}),
				"app-1",
			),
		).toBe(false);
		expect(
			ownsCatalogMcpTool(
				appToolRow({
					toolId: "list_things",
					config: null,
					schemaSourceRef: "app-1:list_things",
				}),
				"app-1",
			),
		).toBe(false);
	});
});

describe("isTedixHostedMcpEndpoint", () => {
	it("accepts subdomains of the tedix MCP hostnames", () => {
		expect(isTedixHostedMcpEndpoint("https://docs.mcp.tedix.dev/mcp")).toBe(
			true,
		);
		expect(isTedixHostedMcpEndpoint("https://X.MCP.TEDIX.TECH/mcp")).toBe(true);
		expect(isTedixHostedMcpEndpoint("https://a.b.mcp.tedix.dev/")).toBe(true);
	});

	it("rejects apex, lookalike, external, and malformed endpoints", () => {
		// The suffix match requires a leading dot, so the apex host fails.
		expect(isTedixHostedMcpEndpoint("https://mcp.tedix.dev")).toBe(false);
		expect(isTedixHostedMcpEndpoint("https://mcp.tedix.dev.evil.example")).toBe(
			false,
		);
		expect(isTedixHostedMcpEndpoint("https://notmcp.tedix.dev")).toBe(false);
		expect(isTedixHostedMcpEndpoint("https://example.com/mcp")).toBe(false);
		expect(isTedixHostedMcpEndpoint("not a url")).toBe(false);
		expect(isTedixHostedMcpEndpoint("")).toBe(false);
		expect(isTedixHostedMcpEndpoint(null)).toBe(false);
		expect(isTedixHostedMcpEndpoint(undefined)).toBe(false);
	});
});

describe("shouldProjectCatalogToolsFromBaseApp", () => {
	const base = {
		mcpEndpointNormalized: null as string | null,
		baseUrl: null as string | null,
	};

	it("does not project externally hosted or endpoint-less upstream apps", () => {
		expect(
			shouldProjectCatalogToolsFromBaseApp({
				toolSource: "upstream_mcp",
				mcpEndpointNormalized: "https://example.com/mcp",
				baseUrl: "https://x.mcp.tedix.dev/mcp",
			}),
		).toBe(false);
		expect(
			shouldProjectCatalogToolsFromBaseApp({
				...base,
				toolSource: "upstream_mcp",
			}),
		).toBe(false);
		expect(
			shouldProjectCatalogToolsFromBaseApp({
				...base,
				toolSource: null as unknown as CatalogApp["toolSource"],
			}),
		).toBe(false);
	});
});

describe("splitToolAnnotations", () => {
	it("returns every dropped key as extras", () => {
		expect(
			splitToolAnnotations({
				readOnlyHint: "yes",
				idempotentHint: true,
				"x-openai-isConsequential": true,
			}),
		).toEqual({
			annotations: { idempotentHint: true },
			extras: { readOnlyHint: "yes", "x-openai-isConsequential": true },
		});
		expect(splitToolAnnotations({ title: "Clean" }).extras).toBeNull();
	});
});

describe("withUpstreamAnnotationsMeta", () => {
	it("merges extras under the namespaced key and leaves meta alone without them", () => {
		const meta = { audience: ["user"] };
		expect(withUpstreamAnnotationsMeta(meta, null)).toBe(meta);
		expect(withUpstreamAnnotationsMeta(null, null)).toBeNull();
		expect(withUpstreamAnnotationsMeta(meta, { cost: 1 })).toEqual({
			audience: ["user"],
			[UPSTREAM_TOOL_ANNOTATIONS_META_KEY]: { cost: 1 },
		});
	});
});
