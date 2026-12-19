import type { AdapterType } from "./adapters";

/** A non-sensitive field stored in an adapter's config. */
export interface ConfigFieldSpec {
	/** Field name in config object */
	name: string;
	/** TypeScript type for documentation */
	type: string;
	/** Whether field is required */
	required: boolean;
	/** Default value if not provided */
	defaultValue?: unknown;
	/** Description for UI */
	description?: string;
}

export const ADAPTER_CONFIG_FIELDS: Record<AdapterType, ConfigFieldSpec[]> = {
	klarna: [
		{
			name: "markets",
			type: "string[]",
			required: false,
			defaultValue: ["DE"],
			description: "Supported markets (e.g., ['DE', 'SE', 'DK'])",
		},
		{
			name: "defaultMarket",
			type: "string",
			required: false,
			defaultValue: "DE",
			description: "Default market for searches",
		},
		{
			name: "fetchOffers",
			type: "boolean",
			required: false,
			defaultValue: true,
			description: "Whether to fetch offers (Phase 2 of search)",
		},
		{
			name: "maxProducts",
			type: "number",
			required: false,
			defaultValue: 20,
			description: "Max products per search",
		},
	],
	shopify: [
		{
			name: "storeDomain",
			type: "string",
			required: true,
			description: "Your Shopify store domain (e.g., mystore.myshopify.com)",
		},
		{
			name: "apiVersion",
			type: "string",
			required: false,
			defaultValue: "2024-01",
			description: "Shopify API version (e.g., '2024-01')",
		},
		{
			name: "includeVariants",
			type: "boolean",
			required: false,
			defaultValue: true,
			description: "Whether to include product variants",
		},
		{
			name: "collectionIds",
			type: "string[]",
			required: false,
			description: "Collection IDs to include (empty = all)",
		},
	],
	custom: [
		{
			name: "baseUrl",
			type: "string",
			required: true,
			description: "Base URL for API requests",
		},
		{
			name: "endpoints.search",
			type: "string",
			required: false,
			description: "Search endpoint path (e.g., '/api/search')",
		},
		{
			name: "endpoints.detail",
			type: "string",
			required: false,
			description: "Detail endpoint path (e.g., '/api/products/:id')",
		},
		{
			name: "auth.type",
			type: "'none' | 'bearer' | 'api_key' | 'basic' | 'oauth2'",
			required: true,
			defaultValue: "none",
			description: "Authentication type",
		},
		{
			name: "auth.headerName",
			type: "string",
			required: false,
			description: "Header name for API key auth (e.g., 'X-API-Key')",
		},
		{
			name: "headers",
			type: "Record<string, string>",
			required: false,
			description: "Custom headers to include",
		},
		{
			name: "itemsPath",
			type: "string",
			required: false,
			description: "Path to items array in response (e.g., 'data.products')",
		},
	],
	webhook: [
		{
			name: "webhookUrl",
			type: "string",
			required: false,
			description: "Webhook endpoint URL (our endpoint that receives data)",
		},
		{
			name: "events",
			type: "string[]",
			required: false,
			description:
				"Events to subscribe to (e.g., ['product.created', 'product.updated'])",
		},
		{
			name: "registrationUrl",
			type: "string",
			required: false,
			description: "Source webhook URL (their endpoint to register with)",
		},
	],
	mcp: [
		{
			name: "serverUrl",
			type: "string",
			required: true,
			description: "Remote MCP server URL",
		},
		{
			name: "toolMap.search",
			type: "string",
			required: true,
			description: "Tool name for search (e.g., search_ads)",
		},
		{
			name: "toolMap.categoryRef",
			type: "string",
			required: false,
			description: "Optional tool name for category reference",
		},
		{
			name: "categoryRefRequired",
			type: "boolean",
			required: false,
			description: "Whether to always call category reference when available",
		},
		{
			name: "allowGeneric",
			type: "boolean",
			required: false,
			description: "Allow search without category reference",
		},
		{
			name: "includeUserText",
			type: "boolean",
			required: false,
			description: "Include userText in search args",
		},
		{
			name: "categoryRefInput.categoryKey",
			type: "string",
			required: false,
			description: "Category key for category reference tool input",
		},
		{
			name: "categoryRefInput.categoryHintKey",
			type: "string",
			required: false,
			description: "Category hint key for category reference tool input",
		},
		{
			name: "categoryRefInput.userTextKey",
			type: "string",
			required: false,
			description: "userText key for category reference tool input",
		},
		{
			name: "searchInput.queryKey",
			type: "string",
			required: false,
			description: "Query key for search tool input",
		},
		{
			name: "searchInput.queriesKey",
			type: "string",
			required: false,
			description: "Queries key for search tool input",
		},
		{
			name: "searchInput.useQueries",
			type: "boolean",
			required: false,
			description: "Send queries[] array instead of query",
		},
		{
			name: "searchInput.userTextKey",
			type: "string",
			required: false,
			description: "userText key for search tool input",
		},
		{
			name: "searchArgs",
			type: "Record<string, unknown>",
			required: false,
			description: "Extra args to merge into search tool call",
		},
		{
			name: "categoryRefArgs",
			type: "Record<string, unknown>",
			required: false,
			description: "Extra args to merge into category reference tool call",
		},
		{
			name: "itemsPath",
			type: "string",
			required: false,
			description: "Path to items array in MCP response",
		},
		{
			name: "totalPath",
			type: "string",
			required: false,
			description: "Path to total count in MCP response",
		},
		{
			name: "categoryRefIdPath",
			type: "string",
			required: false,
			description: "Path to categoryRefId in category reference response",
		},
		{
			name: "categoryPath",
			type: "string",
			required: false,
			description: "Path to category in category reference response",
		},
		{
			name: "attributesPath",
			type: "string",
			required: false,
			description: "Path to attributes in category reference response",
		},
		{
			name: "auth.type",
			type: '"service-binding"',
			required: false,
			description:
				"Route through Tedix's own mcp gateway over the MCP_SERVICE binding instead of fetching serverUrl directly (for internal aggregate entries already gated by their own auth, e.g. client_credentials-backed catalog apps)",
		},
		{
			name: "auth.organizationId",
			type: "string",
			required: false,
			description:
				"Organization to scope the service-binding call to (sent as X-Tedix-Org-Id)",
		},
		{
			name: "auth.mcpSlug",
			type: "string",
			required: false,
			description:
				'Aggregator app slug used to build X-Tedix-Host (e.g. "tedix-unified")',
		},
	],
	internal: [
		{
			name: "endpoint",
			type: "string",
			required: true,
			description: "Endpoint path (e.g., /rpc/catalog/apps or /catalog/apps)",
		},
		{
			name: "transport",
			type: '"rpc" | "rest"',
			required: false,
			defaultValue: "rpc",
			description: "Invocation transport",
		},
		{
			name: "method",
			type: '"GET" | "POST"',
			required: false,
			defaultValue: "GET",
			description: "REST method (only for transport=rest)",
		},
		{
			name: "auth.type",
			type: '"none" | "bearer" | "api_key"',
			required: false,
			defaultValue: "none",
			description: "Auth mode used with auth.token",
		},
		{
			name: "auth.headerName",
			type: "string",
			required: false,
			description: "Header name for api_key auth (default X-API-Key)",
		},
		{
			name: "paramMap",
			type: "Record<string, string>",
			required: false,
			description: "Map standard search params to endpoint-specific keys",
		},
		{
			name: "staticParams",
			type: "Record<string, unknown>",
			required: false,
			description: "Static params merged into each request",
		},
		{
			name: "itemsPath",
			type: "string",
			required: false,
			description: "Path to items array in response",
		},
		{
			name: "totalPath",
			type: "string",
			required: false,
			description: "Path to total count in response",
		},
		{
			name: "sourcePath",
			type: "string",
			required: false,
			description: "Path to source label in response",
		},
		{
			name: "sourceLabel",
			type: "string",
			required: false,
			description: "Static source label override",
		},
	],
};
