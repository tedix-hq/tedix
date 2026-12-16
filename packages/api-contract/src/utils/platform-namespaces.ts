/**
 * Product-noun Code Mode namespaces for the platform API tools.
 *
 * A platform tool's namespace is the leading lowercase run of its router name
 * (`tediEmail/…` → `tedi`, `orgUsage/…` → `org`). That produced 72 namespaces,
 * split names (`tedi`/`tedis`, `app`/`apps`, `org`/`organization`/
 * `organizations`) and namespaces of two tools. Each router root below maps to
 * the product noun it belongs to; a root that is not listed keeps its own name.
 *
 * Authorization never follows these names: scope fallbacks, gateway
 * `toolScopes` keys and the delegated-token Work fence keep reading the router
 * root (`routerRootNamespace`), so merging a namespace cannot widen or narrow
 * what a credential may call. `audit` and `rationale` stay separate because
 * stored skill manifests declare them (`GATEWAY_PLATFORM_MCP_NAMESPACES`).
 */

export const PLATFORM_NAMESPACE_MERGES: Readonly<Record<string, string>> = {
	tedi: "tedis",
	agent: "tedis",
	routing: "tedis",
	role: "tedis",
	poppy: "tedis",
	harness: "tedis",
	earned: "tedis",
	dispatcher: "tedis",
	machines: "tedis",
	app: "apps",
	adapter: "apps",
	aeo: "sites",
	seo: "sites",
	listings: "sites",
	attention: "os",
	directory: "os",
	workspace: "os",
	knowledge: "memory",
	decision: "memory",
	graph: "memory",
	growth: "memory",
	rules: "memory",
	muscle: "skills",
	workflows: "skills",
	tool: "mcp",
	token: "mcp",
	capabilities: "mcp",
	provider: "connections",
	personal: "connections",
	secrets: "connections",
	calendar: "connections",
	org: "organizations",
	organization: "organizations",
	tenant: "organizations",
	user: "organizations",
	support: "organizations",
	governance: "organizations",
	members: "organizations",
	waitlist: "organizations",
	runtime: "billing",
	learning: "analytics",
	flywheel: "analytics",
	production: "analytics",
	repository: "analytics",
	browser: "content",
	docs: "content",
	images: "content",
	voice: "content",
	web: "content",
	model: "catalog",
	descope: "control",
};

/**
 * Code Mode namespace of every platform-audience tool (`mcp.audience:
 * "platform"` on its contract route), whatever its router. Only platform
 * principals mount it; tenant gateways never do.
 */
export const PLATFORM_ADMIN_NAMESPACE = "platform";

/** Router roots that now share `namespace`, for legacy-name compatibility. */
export function legacyPlatformNamespaces(namespace: string): string[] {
	return Object.entries(PLATFORM_NAMESPACE_MERGES)
		.filter(([, target]) => target === namespace)
		.map(([root]) => root);
}

export function mergedPlatformNamespace(root: string): string {
	return PLATFORM_NAMESPACE_MERGES[root] ?? root;
}

/** `tediEmail` → `tedi`: the leading lowercase run of a router name. */
export function routerRootNamespace(routerName: string): string {
	const match = routerName.match(/^[a-z]+/);
	return match ? match[0] : routerName.toLowerCase();
}

type PlatformNamespaceTool = {
	config?: Record<string, unknown> | null;
	toolTypeId?: string | null;
};

/**
 * The router root of a platform RPC tool, or undefined for any other tool.
 * Only first-party RPC rows carry a router endpoint; an OpenAPI or MCP app's
 * `endpoint` is its own path and must never be renamed.
 */
export function platformRouterRoot(
	tool: PlatformNamespaceTool,
): string | undefined {
	const config = tool.config;
	if (tool.toolTypeId !== "rpc" && config?.transport !== "rpc")
		return undefined;
	if (typeof config?._aggregateNamespace === "string") return undefined;
	const endpoint = typeof config?.endpoint === "string" ? config.endpoint : "";
	const router = endpoint.split("/")[0];
	return router ? routerRootNamespace(router) : undefined;
}

/**
 * The namespace authorization should read for `namespace`: the router root
 * when `namespace` is the merged name of that root, otherwise unchanged
 * (a tenant override or an aggregate namespace is already the real name).
 * The platform namespace reads the name the tool would otherwise have: its
 * aggregate mount or its router root.
 */
export function authorizationNamespace(
	tool: PlatformNamespaceTool,
	namespace: string,
): string {
	const mount = tool.config?._aggregateNamespace;
	if (namespace === PLATFORM_ADMIN_NAMESPACE && typeof mount === "string")
		return mount.replace(/[^a-zA-Z0-9_]/g, "_");
	const root = platformRouterRoot(tool);
	return root !== undefined &&
		(mergedPlatformNamespace(root) === namespace ||
			namespace === PLATFORM_ADMIN_NAMESPACE)
		? root
		: namespace;
}

/**
 * `tenant.install_tenant_mcp_apps` → `organizations.install_tenant_mcp_apps`.
 * Stored allowlists name callables by the namespace they had when written.
 */
export function canonicalPlatformCallable(callable: string): string {
	const dot = callable.indexOf(".");
	if (dot <= 0) return callable;
	const namespace = callable.slice(0, dot);
	return Object.hasOwn(PLATFORM_NAMESPACE_MERGES, namespace)
		? `${PLATFORM_NAMESPACE_MERGES[namespace]}${callable.slice(dot)}`
		: callable;
}
