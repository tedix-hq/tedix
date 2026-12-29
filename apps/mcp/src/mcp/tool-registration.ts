import type { AppTool } from "./server-context";

/** A cached or shadowing gateway row must never turn a public Chat read
 * into a different operation or an account-backed call. */
export function matchesPublicCatalogRead(
	tool: AppTool | undefined,
	expected: unknown,
) {
	if (!tool || !expected || typeof expected !== "object") return false;
	const config = tool.config;
	return (
		"rowId" in expected &&
		expected.rowId === tool.id &&
		"updatedAt" in expected &&
		expected.updatedAt === tool.updatedAt &&
		"sourceAppId" in expected &&
		typeof expected.sourceAppId === "string" &&
		config?._sourceAppId === expected.sourceAppId &&
		config.transport === "mcp" &&
		!config.auth &&
		!config.tenantMcpEndpointRequired &&
		!config._sourceAuthRequired &&
		config._sourceVisibility === "public" &&
		tool.writeCapability === "read" &&
		tool.annotations?.destructiveHint !== true &&
		tool.annotations?.readOnlyHint !== false
	);
}

/**
 * Resolve the original MCP request metadata for a registered tool callback.
 *
 * The SDK callback normally exposes `mcpReq._meta`, but the compact-session
 * direct-tool path may omit it after resolving a deferred aggregate tool. The
 * per-request ServerContext retains the original `params._meta`; merge that
 * fallback first so Tasks, elicitation, payment, and trace capabilities survive
 * deferred dispatch without allowing it to override callback-local metadata.
 */
export function resolveToolRequestMeta(
	callbackMeta: Record<string, unknown> | undefined,
	requestMeta: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!callbackMeta && !requestMeta) return undefined;
	return { ...(requestMeta ?? {}), ...(callbackMeta ?? {}) };
}
