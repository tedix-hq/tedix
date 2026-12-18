import {
	DOMAINLESS_WORKSTATION_TOOL_NAMES,
	isAdminAccessLevelOverrideTool,
	toolToAccessLevel,
	toolToCapabilityScope,
} from "@tedix/api-contract/schemas/mcp-capability-scopes";
import { CONTRACT_MCP_ROUTES } from "@tedix/api-contract/generated/contract-mcp-routes";
import {
	PLATFORM_AUDIENCE_ENDPOINTS,
	REVIEWED_RPC_ENDPOINT_SCOPES,
	RPC_ENDPOINT_CAPABILITY_SCOPES,
} from "./reviewed-rpc-endpoint-scopes";
import {
	authorizationNamespace,
	mergedPlatformNamespace,
	PLATFORM_ADMIN_NAMESPACE,
	platformRouterRoot,
	routerRootNamespace,
} from "@tedix/api-contract/utils/platform-namespaces";
import { hasScope, toolToScope } from "./scopes";
import {
	parseToolPolicyMetadata,
	type ToolAnnotations,
	type ToolWriteCapability,
} from "@tedix/api-contract/schemas/tool-policy-metadata";

const CAPABILITY_FAMILY_SCOPE_RE =
	/^mcp:(tedis|apps|memory|skills|content|catalog|observe|messaging|settings|work)$/;

function resolveCapabilityFamilyScope(
	scope: string,
	tool: Pick<ToolAuthShape, "annotations" | "toolId" | "writeCapability">,
): string {
	const declaredDestructive =
		tool.writeCapability === "destructive" ||
		tool.annotations?.destructiveHint === true;
	const declaredWrite =
		tool.writeCapability === "write" ||
		tool.annotations?.readOnlyHint === false;
	const accessLevel = toolToAccessLevel(tool.toolId, {
		...tool.annotations,
		destructiveHint: declaredDestructive,
	});
	const minimumTier =
		(declaredWrite || declaredDestructive) && accessLevel === "read"
			? "write"
			: accessLevel;
	if (!CAPABILITY_FAMILY_SCOPE_RE.test(scope)) {
		if (!declaredWrite && !declaredDestructive) return scope;
		const tieredScope = /^(.*)\.(read|write|admin)$/.exec(scope);
		const family = tieredScope?.[1];
		if (!family || !CAPABILITY_FAMILY_SCOPE_RE.test(family)) {
			return scope;
		}
		const tier = tieredScope[2];
		if (minimumTier === "admin" && tier !== "admin") {
			return `${family}.admin`;
		}
		if (minimumTier === "write" && tier === "read") {
			return `${family}.write`;
		}
		return scope;
	}
	return `${scope}.${minimumTier}`;
}

const NAMESPACE_SCOPE_FALLBACKS: Record<string, string> = {
	app: "mcp:apps",
	app_config: "mcp:apps",
	apps: "mcp:apps",
	assignment: "mcp:apps",
	assignments: "mcp:apps",
	adapter: "mcp:apps",
	adapters: "mcp:apps",
	cron: "mcp:apps",
	domain: "mcp:apps",
	domains: "mcp:apps",
	tool: "mcp:apps",
	tools: "mcp:apps",
	// Tenant app/product surfaces. Their API handlers use apps read/write (or a
	// narrower content/skills capability) and retain tenant ownership checks.
	aeo: "mcp:apps",
	directory: "mcp:apps",
	feature: "mcp:apps",
	generated: "mcp:apps",
	items: "mcp:apps",
	listings: "mcp:apps",
	model: "mcp:apps",
	seo: "mcp:apps",
	snapshots: "mcp:apps",
	widget: "mcp:apps",
	// The Tedix OS domain (workspaces/gadgets/outputs/blueprints/shares/
	// approval rules) is tenant product surface: every handler is org-fenced
	// two-plane (Descope settings:manage + apps:* machine scopes), so the true
	// capability is mcp:apps — the admin catch-all would demand PLATFORM-wide
	// admin for strictly own-org actions and broke bearer callers the moment
	// the aggregate cache rebuilt with real scope metadata.
	os: "mcp:apps",
	// Runtime entitlement is a read-only view of the caller org's own plan.
	runtime: "mcp:observe",
	// Descope AIH management mutates the platform identity control plane. It is
	// intentionally outside every tenant capability family and requires explicit
	// platform authority rather than being left as an unclassified tool.
	descope: "platform:admin",

	brain: "mcp:memory",
	cognitive: "mcp:memory",
	growth: "mcp:memory",
	knowledge: "mcp:memory",
	mission: "mcp:memory",
	projects: "mcp:memory",
	memory: "mcp:memory",
	objective: "mcp:memory",
	objectives: "mcp:memory",
	rationale: "mcp:memory",
	muscle: "mcp:skills",
	skill: "mcp:skills",
	skills: "mcp:skills",

	blog: "mcp:content",
	browser: "mcp:content",
	cms: "mcp:content",
	content: "mcp:content",
	docs: "mcp:content",
	ingest: "mcp:content",
	sync: "mcp:content",

	catalog: "mcp:catalog",
	marketplace: "mcp:catalog",
	submission: "mcp:catalog",
	submissions: "mcp:catalog",

	analytics: "mcp:observe",
	audit: "mcp:observe",
	gateway: "mcp:observe",
	observe: "mcp:observe",
	observability: "mcp:observe",
	storage: "mcp:observe",
	telemetry: "mcp:observe",
	workflow: "mcp:observe",
	workflows: "mcp:observe",
	external: "mcp:observe",
	// Runtime quality/learning reads are tedi-governed operational surfaces.
	flywheel: "mcp:tedis",
	harness: "mcp:tedis",
	kernel: "mcp:tedis",
	learning: "mcp:tedis",
	work: "mcp:work",
	work_item: "mcp:work",
	work_items: "mcp:work",

	approval: "mcp:messaging",
	approvals: "mcp:messaging",
	home: "mcp:messaging",
	message: "mcp:messaging",
	messaging: "mcp:messaging",
	notify: "mcp:messaging",

	tedi: "mcp:tedis",
	tedis: "mcp:tedis",

	// Own-org governance surface (members, connections, org settings). Code Mode
	// derives the namespace from the endpoint router root (`members/list` →
	// `members`, `connections/list` → `connections`, `orgUsage/*` → `org`), so a
	// governance READ that names no exact rule (`list_members`, `list_connections`,
	// `get_org_usage`) otherwise reaches the unclassified-tool error in
	// `toolToCapabilityScope` — demanding PLATFORM-wide admin for a strictly
	// own-org action. Map these to `mcp:settings` (org self-governance), which the
	// `org_admin` operator profile grants and `standard` tedis do not. Destructive
	// members/connections tools (`remove_*`, `delete_*`, `disconnect_*`) trip the
	// name/`destructiveHint` fallback FIRST, so this only loosens the safe reads
	// and non-destructive writes; the individually destructive member ops keep
	// their explicit `TENANT_OPERATOR` overrides above. The mixed
	// `organizations`/`tenantMembership` routers are deliberately NOT mapped here:
	// they carry platform-admin cross-org procedures (syncFromDescope,
	// cancel/delete org) that must stay `platform:admin`.
	member: "mcp:settings",
	members: "mcp:settings",
	connection: "mcp:settings",
	connections: "mcp:settings",
	org: "mcp:settings",
	setting: "mcp:settings",
	settings: "mcp:settings",
	organization: "mcp:settings",
	secrets: "mcp:settings",
	user: "mcp:settings",
	team: "mcp:settings",
	teams: "mcp:settings",

	// Mixed fleet, cross-organization, billing, and security-sensitive routers
	// contain procedures whose API guard is platform-only. A broad tenant
	// fallback would over-grant their siblings, so keep the whole unresolved
	// namespace on explicit platform authority until each procedure is split.
	billing: "platform:admin",
	control: "platform:admin",
	earned: "platform:admin",
	graph: "platform:admin",
	images: "platform:admin",
	organizations: "platform:admin",
	templates: "platform:admin",
	tenant: "platform:admin",
	waitlist: "platform:admin",

	// Video jobs run governed skill workflows guarded by the API's
	// mcp:skills plane.
	video: "mcp:skills",
};

const DANGEROUS_TOOL_NAME_RE =
	/(^|[_.:/-])(clear|delete|destroy|disable|drop|purge|remove|reset|revoke|rotate|truncate|wipe)([_.:/-]|$)/i;

const TEDI_MESSAGING_TOOL_PREFIXES = [
	"message_",
	"messages_",
	"conversation_",
	"conversations_",
] as const;
const TEDI_MESSAGING_TOOL_NAMES = new Set([
	"get_conversation",
	"list_conversations",
	"read_messages",
	"synthesize_spoken_reply",
]);

// The tedi cron bridge uses the durable scheduler directly, without an RPC route.
const NATIVE_TOOL_NAME_SCOPES = new Map([
	["cron", "mcp:apps"],
	["manage_cron_jobs", "mcp:apps"],
]);

const CONTRACT_TOOL_NAME_SCOPES = new Map<string, string>();
const BOUND_ENDPOINTS_BY_TOOL_NAME = new Map<string, string>();
for (const [endpoint, mcp] of CONTRACT_MCP_ROUTES) {
	for (const [name, scope] of Object.entries(mcp.nameScopes ?? {})) {
		const previous = CONTRACT_TOOL_NAME_SCOPES.get(name);
		if (previous && previous !== scope) {
			throw new Error(`Conflicting MCP name scopes for ${name}`);
		}
		CONTRACT_TOOL_NAME_SCOPES.set(name, scope);
	}
	if (mcp.requireToolBinding) {
		const name = mcp.scopeTool ?? mcp.tool;
		if (!name || BOUND_ENDPOINTS_BY_TOOL_NAME.has(name)) {
			throw new Error(`Missing or duplicate MCP binding at ${endpoint}`);
		}
		BOUND_ENDPOINTS_BY_TOOL_NAME.set(name, endpoint);
	}
}

// Native tedi tools also use work_item names without a corresponding RPC row.
const TEDI_WORK_ITEM_TOOL_NAME_RE = /(^|_)work_items?(_|$)/;

export type ToolAuthShape = {
	annotations?: ToolAnnotations | null;
	config?: Record<string, unknown> | null;
	meta?: Record<string, unknown> | null;
	/**
	 * The DECLARED capability. Read alongside `annotations`, never instead of
	 * it, because the row shape this exists for carries a declaration and NO
	 * annotations at all — that is the whole point of declared capability for
	 * upstream servers that send none.
	 */
	writeCapability?: ToolWriteCapability | null;
	authRequired?: boolean;
	toolId: string;
	toolTypeId?: string | null;
	visibility?: string | null;
};

export type ToolNamespaceShape = Pick<ToolAuthShape, "config" | "toolId"> & {
	toolTypeId?: string | null;
};

/**
 * A Tedix RPC tool whose contract route is for platform operators
 * (`mcp.audience: "platform"`), mounted directly or through an aggregate.
 */
export function isPlatformAudienceTool(tool: ToolNamespaceShape): boolean {
	const config = tool.config;
	const endpoint = config?.endpoint;
	return (
		typeof endpoint === "string" &&
		PLATFORM_AUDIENCE_ENDPOINTS.has(endpoint) &&
		(tool.toolTypeId === "rpc" || config?.transport === "rpc")
	);
}

/**
 * Resolve the Code Mode/native authorization namespace from persisted tool
 * metadata. This is shared by discovery, dispatch, scope preview, and Descope
 * manifests so an RPC endpoint such as `appTools/list` never falls back to the
 * tool verb (`list`) on one surface while Code Mode classifies it as
 * `app_config` on another.
 */
export function resolveMcpToolNamespace(
	tool: ToolNamespaceShape,
	namespaceOverrides?: Record<string, string>,
): string {
	// Staff tools share one namespace wherever they are mounted; neither an
	// aggregate prefix nor a tenant override moves them.
	if (isPlatformAudienceTool(tool)) return PLATFORM_ADMIN_NAMESPACE;
	const config = tool.config;
	const aggregateNamespace =
		typeof config?._aggregateNamespace === "string"
			? config._aggregateNamespace
			: undefined;
	if (aggregateNamespace) {
		const sanitized = aggregateNamespace.replace(/[^a-zA-Z0-9_]/g, "_");
		return namespaceOverrides?.[sanitized] ?? sanitized;
	}

	const endpoint =
		typeof config?.endpoint === "string" ? config.endpoint : undefined;
	const endpointPrefix = endpoint?.split("/")[0];
	if (endpointPrefix) {
		const root = routerRootNamespace(endpointPrefix);
		return (
			namespaceOverrides?.[endpointPrefix] ??
			namespaceOverrides?.[root] ??
			(platformRouterRoot(tool) === root ? mergedPlatformNamespace(root) : root)
		);
	}

	const toolIdPrefix = tool.toolId.includes("__")
		? tool.toolId.split("__")[0]
		: undefined;
	if (toolIdPrefix) {
		const sanitized = toolIdPrefix.replace(/[^a-zA-Z0-9_]/g, "_");
		return namespaceOverrides?.[toolIdPrefix] ?? sanitized;
	}

	if (tool.toolTypeId && tool.toolTypeId !== "rpc") return tool.toolTypeId;
	return "tools";
}

export function connectedProviderId(tool: ToolAuthShape): string | null {
	const config = tool.config;
	if (!config || typeof config !== "object") return null;
	const auth = config.auth;
	if (!auth || typeof auth !== "object" || Array.isArray(auth)) return null;
	const authConfig = auth as Record<string, unknown>;
	if (authConfig.type !== "connection") return null;
	const connectionId =
		typeof authConfig.connectionId === "string"
			? authConfig.connectionId.trim()
			: "";
	if (!connectionId) return null;

	const stampedProvider = config._aggregateConnectionProviderId;
	if (
		stampedProvider !== undefined &&
		(typeof stampedProvider !== "string" ||
			stampedProvider.trim() !== connectionId)
	) {
		return null;
	}
	return connectionId;
}

function isConnectedTool(tool: ToolAuthShape): boolean {
	return connectedProviderId(tool) !== null;
}

function sanitizeToolName(name: string): string {
	return name.replace(/[^a-zA-Z0-9_]/g, "_");
}

function isDangerousTool(
	tool: Pick<ToolAuthShape, "annotations" | "toolId" | "writeCapability">,
) {
	// A declared-destructive tool with no upstream annotations reached here as
	// "not dangerous" and fell through to the NAME regex — the same camelCase
	// blind spot the declared column exists to close. The scope tier a tool
	// requires must follow its declaration, not its spelling.
	if (tool.writeCapability === "destructive") return true;
	if (tool.annotations?.destructiveHint === true) return true;
	return DANGEROUS_TOOL_NAME_RE.test(tool.toolId);
}

function normalizeNamespaceForScope(namespace: string): string {
	return namespace.replace(/[^a-zA-Z0-9_]/g, "_").toLowerCase();
}

function hasNamespaceFallbackScope(namespace: string): boolean {
	return (
		NAMESPACE_SCOPE_FALLBACKS[normalizeNamespaceForScope(namespace)] != null
	);
}

function resolveKnownToolCapabilityScope(toolName: string): string | null {
	try {
		return toolToCapabilityScope(toolName);
	} catch {
		return null;
	}
}

// External product tools (Notion, Gmail, Calendar, ...) mounted into a gateway
// carry provider tool names that no Tedix rule knows, so they failed closed
// until someone added a namespace key to the gateway's toolScopes. They act on
// the organization's own product content, so they default to the content
// family. The tier still follows the declaration: reads need `.read`, writes
// `.write`, and destructive or unclassified verbs `.admin`. A gateway key for
// the namespace or tool is checked first and always wins.
const EXTERNAL_PRODUCT_FALLBACK_SCOPE = "mcp:content";

function isMountedExternalProductTool(tool: ToolAuthShape): boolean {
	const config = tool.config;
	if (!config) return false;
	return (
		(config.transport === "mcp" || config.transport === "external") &&
		typeof config._sourceAppSlug === "string" &&
		tool.toolId.includes("__")
	);
}

function resolveNamespaceFallbackScope(
	tool: ToolAuthShape,
	namespace: string,
	mcpConfig?: Record<string, unknown>,
): string {
	const rpcEndpoint =
		tool.toolTypeId === "rpc" && typeof tool.config?.endpoint === "string"
			? tool.config.endpoint
			: undefined;
	const mcp = rpcEndpoint ? CONTRACT_MCP_ROUTES.get(rpcEndpoint) : undefined;
	const rawName = rawToolName(tool.toolId);
	if (mcp?.toolScope && rawName === (mcp.scopeTool ?? mcp.tool)) {
		return mcp.toolScope;
	}
	const endpointScope =
		namespace === "home" && mcp?.homeAliases?.includes(rawName)
			? mcp.homeScope
			: rpcEndpoint && RPC_ENDPOINT_CAPABILITY_SCOPES.get(rpcEndpoint);
	if (endpointScope) {
		// Exact RPC policy is a floor even when a name override classifies a
		// revision as an ordinary write. Explicit destructive metadata wins.
		if (
			(tool.writeCapability === "destructive" ||
				tool.annotations?.destructiveHint === true) &&
			/^mcp:.*\.(read|write)$/.test(endpointScope)
		) {
			return endpointScope.replace(/\.(read|write)$/, ".admin");
		}
		return resolveCapabilityFamilyScope(endpointScope, tool);
	}

	const nameScope =
		CONTRACT_TOOL_NAME_SCOPES.get(rawName) ??
		NATIVE_TOOL_NAME_SCOPES.get(rawName);
	if (nameScope) {
		return resolveCapabilityFamilyScope(nameScope, tool);
	}
	if (TEDI_WORK_ITEM_TOOL_NAME_RE.test(rawName)) {
		return resolveCapabilityFamilyScope("mcp:work", tool);
	}
	if (isAdminAccessLevelOverrideTool(rawName)) {
		return resolveCapabilityFamilyScope(toolToCapabilityScope(rawName), tool);
	}
	// A domain-less workstation name proves nothing once it carries an aggregate
	// prefix: `read` means "this tedi's workstation" only on the tedi's own
	// server, where the id is unprefixed. Consulting the exact-name rule for
	// `<ns>__read` let ANY unmapped namespace borrow `mcp:tedis` — the whole
	// bare set did, while `<ns>__frobnicate` correctly failed closed. Prefixed,
	// these fall through to the namespace below, which throws when it is
	// unknown. Names that carry their own domain (`messages_read`,
	// `work_item_get`) are unaffected, which keeps the tedi-slug namespaces
	// (`ceo__messages_read`, `cto__work_item_get`) resolving as they always have.
	const prefixedDomainlessWorkstationTool =
		tool.toolId.includes("__") &&
		DOMAINLESS_WORKSTATION_TOOL_NAMES.has(rawName);
	const configuredAggregateTediNamespace = Array.isArray(
		mcpConfig?.aggregateTedis,
	)
		? mcpConfig.aggregateTedis.some((entry) => {
				if (!entry || typeof entry !== "object" || Array.isArray(entry))
					return false;
				const configured = (entry as Record<string, unknown>).namespace;
				return (
					typeof configured === "string" &&
					normalizeNamespaceForScope(configured) ===
						normalizeNamespaceForScope(namespace)
				);
			})
		: false;
	if (prefixedDomainlessWorkstationTool && configuredAggregateTediNamespace) {
		return resolveCapabilityFamilyScope("mcp:tedis", tool);
	}
	const knownToolScope = prefixedDomainlessWorkstationTool
		? null
		: resolveKnownToolCapabilityScope(rawName);
	if (knownToolScope) {
		return resolveCapabilityFamilyScope(knownToolScope, tool);
	}

	const reviewedScope = rpcEndpoint
		? REVIEWED_RPC_ENDPOINT_SCOPES[rpcEndpoint]
		: undefined;
	const normalizedNamespace = normalizeNamespaceForScope(namespace);
	const namespaceScope = NAMESPACE_SCOPE_FALLBACKS[normalizedNamespace];
	// Mixed routers reserve platform authority for unresolved endpoints.
	if (namespaceScope === "platform:admin" && reviewedScope) {
		return resolveCapabilityFamilyScope(reviewedScope, tool);
	}
	if (namespaceScope) return resolveCapabilityFamilyScope(namespaceScope, tool);

	if (TEDI_MESSAGING_TOOL_NAMES.has(rawName)) {
		return resolveCapabilityFamilyScope("mcp:messaging", tool);
	}
	if (
		TEDI_MESSAGING_TOOL_PREFIXES.some((prefix) => rawName.startsWith(prefix))
	) {
		return resolveCapabilityFamilyScope("mcp:messaging", tool);
	}
	if (isMountedExternalProductTool(tool)) {
		return resolveCapabilityFamilyScope(EXTERNAL_PRODUCT_FALLBACK_SCOPE, tool);
	}

	if (prefixedDomainlessWorkstationTool) {
		// Same refusal the exact-name table gives an unknown tool, reported
		// against the id the caller actually sent so the failure names the
		// namespace that could not be mapped.
		throw new Error(`Missing MCP capability mapping for tool: ${tool.toolId}`);
	}
	if (reviewedScope) return resolveCapabilityFamilyScope(reviewedScope, tool);
	return resolveCapabilityFamilyScope(toolToCapabilityScope(rawName), tool);
}

function rawToolName(toolId: string): string {
	return toolId.includes("__")
		? toolId.split("__").slice(1).join("__")
		: toolId;
}

export function inferToolNamespace(toolId: string): string {
	if (toolId.includes("__")) return toolId.split("__")[0] ?? toolId;
	const root = toolId.split("_")[0];
	return root || toolId;
}

export function resolveMcpToolRequiredScopes(
	tool: ToolAuthShape,
	namespace: string,
	mcpConfig: Record<string, unknown> | undefined,
	options: {
		fallbackOnAuthenticatedAuthMode?: boolean;
		toolCall?: { arguments: unknown };
		/** Trusted server-side policy evaluation; never accepted from MCP input. */
		verifiedBoundedCall?: boolean;
	} = {},
): string[] {
	// Merged product namespaces never change what a credential may call: scope
	// fallbacks and gateway `toolScopes` keys still read the router root.
	namespace = authorizationNamespace(tool, namespace);
	const endpoint = tool.config?.endpoint;
	const mcp =
		typeof endpoint === "string"
			? CONTRACT_MCP_ROUTES.get(endpoint)
			: undefined;
	const isRpc = tool.toolTypeId === "rpc";
	if (isRpc && mcp?.fixedScope && !mcp.requireToolBinding) {
		return [mcp.fixedScope];
	}
	const rawName = rawToolName(tool.toolId);
	const boundEndpoint = BOUND_ENDPOINTS_BY_TOOL_NAME.get(rawName);
	// Reject a mismatched name or endpoint before configurable scope checks.
	if (
		(boundEndpoint || mcp?.requireToolBinding) &&
		(!isRpc || boundEndpoint !== endpoint)
	) {
		throw new Error(
			`Missing MCP capability mapping for tool: ${tool.toolId} (invalid RPC binding)`,
		);
	}
	if (isRpc && mcp?.fixedScope) return [mcp.fixedScope];

	if (isConnectedTool(tool)) {
		const risk = parseToolPolicyMetadata(tool.meta)?.riskTier;
		if (risk === "high_impact_write" || risk === "external_side_effect")
			return ["connections.execute", "connections.admin"];
		if (options.toolCall && options.verifiedBoundedCall === true)
			return ["connections.execute"];
		if (isDangerousTool(tool))
			return ["connections.execute", "connections.admin"];
		// Upstream hints and the column derived from them cannot independently
		// establish read authority. This server-owned declaration is recorded on
		// the exact configured tool after review, never copied from upstream meta.
		const reviewedRead =
			tool.config?.connectionReadOnly === true &&
			tool.writeCapability === "read" &&
			tool.annotations?.readOnlyHint !== false;
		return reviewedRead ? ["connections.read"] : ["connections.execute"];
	}

	if (mcpConfig?.enforcePolicies === true) {
		return [toolToScope(tool.toolId)];
	}

	const toolScopes = mcpConfig?.toolScopes as
		| Record<string, string[]>
		| undefined;
	const safeName = sanitizeToolName(rawName);
	const knownToolKeys = [tool.toolId, rawName, safeName];
	if (isRpc && mcp?.renameFrom && rawName === mcp.tool) {
		const prefix = tool.toolId.slice(0, -rawName.length);
		knownToolKeys.push(
			`${prefix}${mcp.renameFrom}`,
			mcp.renameFrom,
			sanitizeToolName(mcp.renameFrom),
		);
	}
	for (const key of [...knownToolKeys, namespace, "*"]) {
		if (!toolScopes || !Object.hasOwn(toolScopes, key)) continue;
		const configuredScopes = toolScopes[key] ?? [];
		if (
			configuredScopes.length > 0 ||
			(tool.authRequired !== true &&
				tool.visibility !== "private" &&
				!isDangerousTool(tool))
		) {
			// Unified gateways put both Work tiers on the namespace for the
			// operator bridge. These read-only projections' API contracts need
			// only Work read, so a Work reader can see them.
			const scopes =
				key === "work" &&
				namespace === "work" &&
				isRpc &&
				tool.config?.transport === "rpc" &&
				mcp?.workNamespaceReadOnly &&
				configuredScopes.includes("mcp:work.read")
					? configuredScopes.filter((scope) => scope !== "mcp:work.write")
					: configuredScopes;
			return [
				...new Set(
					scopes.map((scope) => resolveCapabilityFamilyScope(scope, tool)),
				),
			];
		}
	}

	const authMode =
		(mcpConfig?.authMode as string | undefined) ?? "authenticated";
	const shouldFallback =
		!!toolScopes ||
		(options.fallbackOnAuthenticatedAuthMode === true &&
			(authMode === "authenticated" ||
				authMode === "hybrid" ||
				authMode === "proxy-target")) ||
		tool.authRequired === true ||
		tool.visibility === "private" ||
		isDangerousTool(tool) ||
		!hasNamespaceFallbackScope(namespace);

	if (!shouldFallback) return [];
	return [resolveNamespaceFallbackScope(tool, namespace, mcpConfig)];
}

export function isMcpToolVisibleToCaller(
	tool: ToolAuthShape,
	namespace: string,
	mcpConfig: Record<string, unknown> | undefined,
	caller: { authType?: string | null; scopes?: string[] },
	options: { fallbackOnAuthenticatedAuthMode?: boolean } = {},
): boolean {
	let requiredScopes: string[];
	try {
		requiredScopes = resolveMcpToolRequiredScopes(
			tool,
			namespace,
			mcpConfig,
			options,
		);
	} catch (error) {
		if (
			error instanceof Error &&
			error.message.startsWith("Missing MCP capability mapping for tool:")
		) {
			return false;
		}
		throw error;
	}
	if (requiredScopes.length === 0) return true;

	if (caller.authType === "service") return true;
	if (!caller.authType) return false;

	const scopes = caller.scopes ?? [];
	return requiredScopes.every((requiredScope) =>
		hasScope(scopes, requiredScope),
	);
}
