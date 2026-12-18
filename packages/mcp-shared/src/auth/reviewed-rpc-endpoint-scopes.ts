import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";

/**
 * Reviewed MCP capability scopes for Tedix RPC endpoints, read from the
 * `mcp` block on each oRPC contract route. They resolve inside aggregate
 * namespaces (`tedix_unified`) instead of failing closed.
 *
 * A route's `mcp.scope` was derived from its API guard (AUTHZ middleware and
 * handler checks) and is never looser than the tool's dedicated-namespace
 * resolution: the family follows that namespace, the tier is the higher of
 * the two within that family. A `platform` or `service` route without its own
 * scope is `platform:admin`. The API guard still runs after this MCP gate.
 */
function reviewedScopes(): Record<string, string> {
	const scopes: Record<string, string> = {};
	for (const [endpoint, mcp] of CONTRACT_MCP_ROUTES) {
		const scope =
			mcp.scope ??
			((mcp.audience ?? "tenant") === "tenant" ? undefined : "platform:admin");
		if (scope) scopes[endpoint] = scope;
	}
	return scopes;
}

export const REVIEWED_RPC_ENDPOINT_SCOPES: Record<string, string> =
	reviewedScopes();

/** Endpoint floors checked before name and namespace fallback. */
export const RPC_ENDPOINT_CAPABILITY_SCOPES = new Map<string, string>();
for (const [endpoint, mcp] of CONTRACT_MCP_ROUTES) {
	const reviewed = REVIEWED_RPC_ENDPOINT_SCOPES[endpoint];
	const scope =
		typeof mcp.endpointScope === "string"
			? mcp.endpointScope
			: mcp.endpointScope === true || reviewed === "platform:admin"
				? reviewed
				: undefined;
	if (scope) RPC_ENDPOINT_CAPABILITY_SCOPES.set(endpoint, scope);
}

/**
 * Endpoints whose contract route declares `mcp.audience: "platform"`. Their
 * tools are staff tools: Code Mode serves them under one `platform` namespace
 * and tenant gateways never mount them.
 */
export const PLATFORM_AUDIENCE_ENDPOINTS: ReadonlySet<string> = new Set(
	[...CONTRACT_MCP_ROUTES]
		.filter(([, mcp]) => mcp.audience === "platform")
		.map(([endpoint]) => endpoint),
);
