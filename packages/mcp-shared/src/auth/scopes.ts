/**
 * @tedix/mcp — MCP Scope Utilities
 *
 * Scope convention helpers for MCP tool-level authorization.
 * Descope Agentic Identity Hub uses `mcp:<tool>` scope convention.
 *
 * Extracted from @tedix/api-contract/schemas/mcp-scopes and extended
 * with tedi-specific scopes for the tedi runtime MCP server.
 *
 * @see https://docs.descope.com/agentic-identity-hub
 */

import {
	CAPABILITY_PROFILES,
	type CapabilityScope,
	type McpCapabilityProfile,
	PLATFORM_OPERATOR_SCOPE,
	PLATFORM_SCOPES,
	type PlatformOperatorScope,
	type PlatformScope,
} from "./scope-metadata";

export {
	CAPABILITY_PROFILES,
	CAPABILITY_SCOPE_METADATA,
	CAPABILITY_SCOPES,
	type CapabilityScope,
	type CapabilityScopeMetadata,
	type McpCapabilityProfile,
	PLATFORM_OPERATOR_SCOPE,
	PLATFORM_SCOPES,
	type PlatformOperatorScope,
	type PlatformScope,
} from "./scope-metadata";

// =============================================================================
// SCOPE CONVERSION
// =============================================================================

/**
 * Convert a tool ID to an MCP scope string.
 * Replaces underscores with dots per Descope convention.
 *
 * @example toolToScope("invoice_create") // "mcp:invoice.create"
 * @example toolToScope("search_listings") // "mcp:search.listings"
 */
export function toolToScope(toolId: string): string {
	return `mcp:${toolId.replace(/_/g, ".")}`;
}

/**
 * Resolve scopes for a tedi based on its capability profile.
 * Falls back to "standard" for unknown profiles.
 */
export function resolveTediScopes(
	profile: string | null | undefined,
): readonly (CapabilityScope | PlatformScope | PlatformOperatorScope)[] {
	if (profile && profile in CAPABILITY_PROFILES) {
		return [
			...CAPABILITY_PROFILES[profile as McpCapabilityProfile],
			"connections.execute",
			...(profile === "org_admin" || profile === "platform_admin"
				? (["connections.admin"] as const)
				: []),
			...(profile === "platform_admin"
				? ([PLATFORM_OPERATOR_SCOPE] as const)
				: []),
		];
	}
	return [...CAPABILITY_PROFILES.standard, "connections.execute"];
}

// =============================================================================
// TEDI-SPECIFIC SCOPES (for apps/tedi runtime MCP server)
// =============================================================================

/**
 * Tedi runtime scopes -- used by the tedi Worker MCP server for
 * channel, event, permission, brain, cognitive, skill, and config operations.
 */
export const TEDI_MCP_SCOPES = [
	"tedi:channel.read",
	"tedi:channel.write",
	"tedi:events.read",
	"tedi:permissions.read",
	"tedi:permissions.write",
	"tedi:brain.read",
	"tedi:brain.write",
	"tedi:cognitive.read",
	"tedi:cognitive.write",
	"tedi:email.read",
	"tedi:email.write",
	"tedi:skills.read",
	"tedi:skills.write",
	"tedi:browser.read",
	"tedi:browser.write",
	"tedi:config.read",
	"tedi:config.write",
	"tedi:admin",
] as const;

export type TediMcpScope = (typeof TEDI_MCP_SCOPES)[number];

const TEDI_MCP_READ_SCOPE_BY_NAME = new Map<string, TediMcpScope>([
	["conversation_get", "tedi:channel.read"],
	["conversations_list", "tedi:channel.read"],
	["mcp_read_resource", "tedi:skills.read"],
	["mcp_directory_read", "tedi:skills.read"],
]);

const TEDI_MCP_READ_SCOPE_BY_PREFIX: ReadonlyArray<
	readonly [string, TediMcpScope]
> = [
	["messages_read", "tedi:channel.read"],
	["audit_memory", "tedi:brain.read"],
	["read_execution", "tedi:permissions.read"],
];

const TEDI_MCP_READ_ONLY_PREFIXES = [
	"audit_",
	"artifact_list",
	"artifact_read",
	"describe_",
	"diff_",
	"get_",
	"list_",
	"messages_read",
	"read_",
	"repo_commit_status",
	"repo_load",
	"validate_",
] as const;

export function isTediMcpToolReadOnly(toolName: string): boolean {
	return (
		["read", "ls", "find", "grep"].includes(toolName) ||
		TEDI_MCP_READ_SCOPE_BY_NAME.has(toolName) ||
		TEDI_MCP_READ_ONLY_PREFIXES.some((prefix) => toolName.startsWith(prefix))
	);
}

export function requiredTediMcpToolScope(
	toolName: string,
	readOnly = isTediMcpToolReadOnly(toolName),
): TediMcpScope {
	const exactReadScope = TEDI_MCP_READ_SCOPE_BY_NAME.get(toolName);
	if (exactReadScope) return exactReadScope;
	for (const [prefix, scope] of TEDI_MCP_READ_SCOPE_BY_PREFIX)
		if (toolName.startsWith(prefix)) return scope;
	if (toolName === "run_tedi_turn" || toolName === "send_tedi_message")
		return "tedi:channel.write";
	if (
		[
			"open_computer",
			"close_computer",
			"exec",
			"read_execution",
			"cancel_execution",
		].includes(toolName)
	)
		return readOnly ? "tedi:permissions.read" : "tedi:permissions.write";
	return readOnly ? "tedi:config.read" : "tedi:config.write";
}

// =============================================================================
// SCOPE BUILDERS
// =============================================================================

/**
 * Build the full scopes_supported array from app tool IDs.
 * Includes platform scopes + tool-level scopes with mcp: prefix.
 *
 * @example
 * buildScopesSupported(["search_listings", "get_item"])
 * // ["email", "mcp:get.item", "mcp:search.listings", "connections.execute", "profile"]
 */
export function buildScopesSupported(toolIds: string[]): string[] {
	const scopes = new Set<string>([
		...PLATFORM_SCOPES,
		...toolIds.map(toolToScope),
	]);
	return [...scopes].sort();
}

/**
 * Check if a set of granted scopes satisfies a required scope.
 * Supports wildcard scope "*" which grants everything.
 */
export function hasScope(
	grantedScopes: string[],
	requiredScope: string,
): boolean {
	if (grantedScopes.includes("*")) return true;
	// Existing billing readers hold the broader settings read grant.
	if (
		requiredScope === "mcp:billing.read" &&
		grantedScopes.includes("mcp:settings.read")
	)
		return true;
	// Execute is the existing provider read/write authority. Read is its
	// narrower independently grantable subset, never a write/admin substitute.
	if (
		requiredScope === "connections.read" &&
		grantedScopes.includes("connections.execute")
	)
		return true;
	if (grantedScopes.includes("mcp:*") && requiredScope.startsWith("mcp:")) {
		return true;
	}
	if (grantedScopes.includes("tedi:*") && requiredScope.startsWith("tedi:")) {
		return true;
	}
	if (
		grantedScopes.includes("tedi:admin") &&
		requiredScope.startsWith("tedi:")
	) {
		return true;
	}
	const tediParentScope = requiredScope.match(
		/^(tedi:[a-z0-9-]+)\.(read|write|admin)$/,
	)?.[1];
	if (tediParentScope && grantedScopes.includes(tediParentScope)) return true;
	return grantedScopes.includes(requiredScope);
}

/**
 * Exact-correspondence translations from granular MCP grants to apps/api's
 * machine vocabulary (for example, mcp:tedis.read -> tedis:read).
 * Neither platform:admin nor wildcard grants expand into machine scopes.
 * Callers forward original grants alongside these translations so API guards
 * requiring MCP vocabulary, such as mcp:memory.read, can match them exactly.
 * Extend this mapping with the AUTHZ guards in apps/api/src/rpc/orpc.ts.
 */
const GRANULAR_MACHINE_TRANSLATIONS: Record<string, readonly string[]> = {
	"mcp:tedis.read": ["tedis:read"],
	"mcp:tedis.write": ["tedis:write"],
	"mcp:tedis.admin": ["tedis:read", "tedis:write"],
	"mcp:apps.read": ["apps:read", "tools:read"],
	"mcp:apps.write": ["apps:write", "tools:write"],
	"mcp:apps.admin": [
		"apps:read",
		"apps:write",
		"tools:read",
		"tools:write",
		"adapters:write",
		"catalog:manage",
	],
	"mcp:observe.read": ["analytics:read"],
	"mcp:observe.write": ["analytics:read"],
	"mcp:observe.admin": ["analytics:read"],
	"mcp:billing.read": ["billing:read"],
	"mcp:settings.read": ["billing:read"],
	"mcp:settings.write": ["billing:read", "billing:write"],
	"mcp:settings.admin": [
		"billing:read",
		"billing:write",
		"earned-delegation:govern",
	],
	"mcp:catalog.write": ["catalog:manage"],
	"mcp:catalog.admin": ["catalog:manage"],
	"mcp:work.read": ["work:read"],
	"mcp:work.write": ["work:read", "work:write"],
	"mcp:work.admin": [
		"work:read",
		"work:write",
		"work:accept",
		"work:cancel",
		"work:review",
		"work:complete",
	],
};

export function delegatedMachineScopes(grantedScopes: string[]): string[] {
	const machine = new Set<string>();
	for (const scope of grantedScopes) {
		for (const translated of GRANULAR_MACHINE_TRANSLATIONS[scope] ?? []) {
			machine.add(translated);
		}
	}
	return [...machine].sort();
}
