// Consumers may load only @orpc/openapi/extensions/route, so load the
// package's root declarations explicitly before augmenting them.
import type {} from "@orpc/openapi";

/**
 * What the MCP edge needs to know about a contract route, declared once on the
 * route itself: `oc.route({ method: "POST", mcp: { scope: "mcp:work.write" } })`.
 * A route with no `mcp` block is a tenant route with no reviewed scope, shown
 * and metered like any other.
 */
export interface McpRouteMeta {
	/**
	 * Who may reach the route. `tenant` is the default. `platform` is for
	 * platform operators and `service` for internal service bindings; both need
	 * `platform:admin` unless `scope` says otherwise, and both are left out of
	 * the tenant projection unless a caller asks for internal routes.
	 */
	audience?: "tenant" | "platform" | "service";
	/** Reviewed capability scope that resolves for this exact endpoint in every namespace. */
	scope?: string;
	/** True when no MCP tool may ever be projected from this route. */
	hidden?: boolean;
	/** False when a call stays open to an organization at its credit limit. */
	metered?: boolean;
}

declare module "@orpc/openapi" {
	interface OpenAPIMeta {
		mcp?: McpRouteMeta;
	}
}
