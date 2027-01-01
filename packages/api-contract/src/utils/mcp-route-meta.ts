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
	/** Reviewed capability scope used when the namespace and tool name do not decide it. */
	scope?: string;
	/** Stable override for the projected tool id. */
	tool?: string;
	/** Short tool description when the OpenAPI route needs more detail. */
	description?: string;
	/** Operator kind for projection and destructive confirmation. */
	kind?: "read" | "write" | "destructive";
	/** Impact recorded after the operation applies. Approval still uses the tool kind and policy. */
	writeRisk?: "high";
	/** Exact previously stored id to rename in place to `tool`. */
	renameFrom?: string;
	/** True when no MCP tool may ever be projected from this route. */
	hidden?: boolean;
	/** True when sync must also remove any previously projected row. */
	retired?: boolean;
	/** False when a call stays open to an organization at its credit limit. */
	metered?: boolean;
	/** Use `scope` (true), or this explicit floor, before name and namespace rules. */
	endpointScope?: true | string;
	/** API scopes for this exact approved RPC call. An empty list delegates no machine authority. */
	approvedMachineScopes?: string[];
	/** Name-only fallbacks that also cover native tools and previously stored rows. */
	nameScopes?: Record<string, string>;
	/** Messaging aliases on Home; other mounts keep the ordinary endpoint scope. */
	homeAliases?: string[];
	homeScope?: string;
	/** Exact scope for this endpoint and its canonical name, without kind escalation. */
	toolScope?: string;
	/** Name used for scope matching when the callable name is not a projection override. */
	scopeTool?: string;
	/** Require the exact RPC endpoint and name before considering other scope rules. */
	requireToolBinding?: boolean;
	/** Exact scope that gateway configuration may not override. */
	fixedScope?: string;
	/** A Work read still suffices when the gateway config lists both Work tiers. */
	workNamespaceReadOnly?: boolean;
}

declare module "@orpc/openapi" {
	interface OpenAPIMeta {
		mcp?: McpRouteMeta;
	}
}
