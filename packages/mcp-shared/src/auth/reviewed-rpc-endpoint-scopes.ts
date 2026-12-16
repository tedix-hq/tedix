import { listContractMcpRoutes } from "@tedix/api-contract/utils/contract-routers";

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
	for (const [endpoint, mcp] of listContractMcpRoutes()) {
		const scope =
			mcp.scope ??
			((mcp.audience ?? "tenant") === "tenant" ? undefined : "platform:admin");
		if (scope) scopes[endpoint] = scope;
	}
	return scopes;
}

export const REVIEWED_RPC_ENDPOINT_SCOPES: Record<string, string> =
	reviewedScopes();
