import type { InternalAppTool } from "./aggregate-types";

const EMPTY_INPUT_SCHEMA = { type: "object" } as const;

export function isDiscoveryShardTool(config: object | null | undefined) {
	return (
		(config as { _discoveryShard?: unknown } | null)?._discoveryShard === true
	);
}

/** Keep the fields discovery ranks and authorizes, without full schemas. */
export function compactDiscoveryShardTool(
	tool: InternalAppTool,
	schemaFree: boolean,
): InternalAppTool {
	const config = Object.fromEntries(
		Object.entries(tool.config ?? {}).filter(
			([key]) =>
				key.startsWith("_aggregate") ||
				key.startsWith("_source") ||
				[
					"_multiOrgOrganizationId",
					"_forwardedQueryParams",
					"auth",
					"transport",
					"endpoint",
					"method",
					"mcpToolName",
					"nativeDirect",
					"payment",
					"x-tedix/payment",
				].includes(key),
		),
	);
	const prefix = tool.config?._aggregateNamespace;
	const sourceToolId =
		typeof prefix === "string" && tool.toolId.startsWith(`${prefix}__`)
			? tool.toolId.slice(prefix.length + 2)
			: tool.toolId;
	return {
		...tool,
		inputSchema: EMPTY_INPUT_SCHEMA as InternalAppTool["inputSchema"],
		inputSchemaChars:
			tool.inputSchemaChars ??
			(!schemaFree && !isDiscoveryShardTool(tool.config)
				? JSON.stringify(tool.inputSchema).length
				: undefined),
		outputSchema: null,
		outputTemplate: null,
		icons: null,
		meta: Object.fromEntries(
			Object.entries(tool.meta ?? {}).filter(([key]) =>
				["source", "com.tedix/policy", "x-tedix/payment"].includes(key),
			),
		),
		toolCspDomains: undefined,
		config: {
			...config,
			_discoveryShard: true,
			_discoverySourceToolId: sourceToolId,
		},
	};
}
