import { MCP_GRANULAR_CAPABILITY_SCOPES } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import {
	MCP_PLATFORM_SCOPES,
	MCP_SCOPE_POLICY,
} from "@tedix/api-contract/utils/mcp-scope-catalog";

// =============================================================================
// PLATFORM SCOPES
// =============================================================================

/**
 * Standard platform scopes (non-tool).
 * Always included in scopes_supported regardless of tool configuration.
 *
 * - `connections.read`: Invoke reviewed read-only connected-provider tools.
 * - `connections.execute`: Invoke an authorized connected provider. Credential
 *   retrieval remains an internal implementation detail.
 * - `profile`: User profile read access (OpenID Connect standard)
 * - `email`: User email access (OpenID Connect standard)
 */
export const PLATFORM_SCOPES = MCP_PLATFORM_SCOPES;

export type PlatformScope =
	| keyof typeof MCP_SCOPE_POLICY.connectionScopes
	| keyof typeof MCP_SCOPE_POLICY.protocolScopes;
export const PLATFORM_OPERATOR_SCOPE = "platform:admin" as const;
export type PlatformOperatorScope = typeof PLATFORM_OPERATOR_SCOPE;

// =============================================================================
// CAPABILITY SCOPES
// =============================================================================

/**
 * Granular capability scopes for tool-level authorization.
 * Each domain maps tools to explicit read/write/admin grants — see
 * `packages/api-contract/src/schemas/mcp-capability-scopes.ts` (`PREFIX_RULES`,
 * `toolToCapabilityScope()`).
 *
 * `mcp:tedis.read` through `mcp:settings.admin` are exact capability grants.
 * `platform:admin` is defined separately and implies none of these capabilities.
 */
export const CAPABILITY_SCOPES = Object.keys(
	MCP_GRANULAR_CAPABILITY_SCOPES,
) as Array<keyof typeof MCP_GRANULAR_CAPABILITY_SCOPES>;

export type CapabilityScope = (typeof CAPABILITY_SCOPES)[number];

// =============================================================================
// CAPABILITY SCOPE CATALOG
// =============================================================================

/**
 * Human-readable descriptions of each capability scope.
 *
 * Lives beside the scopes it describes rather than being mirrored into
 * `@tedix/api-contract`, for the same reason the RBAC catalog does: this is
 * static build-time data, so a second copy on the wire would buy nothing and
 * add one more surface that can disagree with what the MCP edge enforces. This
 * catalog derives from the API contract capability scopes and product surfaces
 * consume it directly.
 *
 * This catalog drives the product-facing explanation of each exact grant.
 */
export interface CapabilityScopeMetadata {
	/** Short label, sentence case. */
	label: string;
	/** One sentence on what holding this scope permits. */
	description: string;
	/**
	 * True when the scope is meant for people administering a tenant rather than
	 * for a tedi identity. Mirrors `NON_TEDI_CAPABILITY_SCOPES` below, which is
	 * what actually withholds them from a worker's default profile.
	 */
	humanOnly: boolean;
}

const DOMAIN_LABELS: Record<string, string> = {
	tedis: "Tedis",
	apps: "Apps",
	memory: "Memory",
	skills: "Skills",
	content: "Website content",
	catalog: "App catalog",
	observe: "Activity and health",
	messaging: "Messages and approvals",
	billing: "Billing",
	settings: "Organization settings",
	work: "Tasks",
};

const LEVEL_LABELS: Record<string, string> = {
	read: "view",
	write: "change",
	admin: "manage",
};

/** `mcp:work.read` → `Tasks: view`; an unlisted name keeps its own words. */
function scopeLabel(scope: string): string {
	const [domain = "", level = ""] = scope.replace("mcp:", "").split(".");
	return `${DOMAIN_LABELS[domain] ?? domain}: ${LEVEL_LABELS[level] ?? level}`;
}

export const CAPABILITY_SCOPE_METADATA: Record<
	CapabilityScope,
	CapabilityScopeMetadata
> = Object.fromEntries(
	Object.entries(MCP_GRANULAR_CAPABILITY_SCOPES).map(([scope, description]) => [
		scope,
		{
			label: scopeLabel(scope),
			description,
			humanOnly: scope.startsWith("mcp:settings."),
		},
	]),
) as Record<CapabilityScope, CapabilityScopeMetadata>;

/**
 * Capability scopes a tedi identity must never receive by default.
 * `mcp:settings.*` is human-admin governance (org
 * members, connections, org settings) and is granted to people, not workers.
 */
const NON_TEDI_CAPABILITY_SCOPES: readonly CapabilityScope[] = [
	...CAPABILITY_SCOPES.filter((scope) => scope.endsWith(".admin")),
	"mcp:billing.read",
	"mcp:settings.read",
	"mcp:settings.write",
];

/**
 * MCP capability profiles -- config-driven scope assignment for tedi identities.
 * Source of truth for profile values is D1 `tedis.mcp_capability_profile`.
 */
export const CAPABILITY_PROFILES = {
	/** Standard tedi -- read/write worker capabilities, no admin/settings scopes. */
	standard: CAPABILITY_SCOPES.filter(
		(s) => !NON_TEDI_CAPABILITY_SCOPES.includes(s),
	),
	/**
	 * Content-admin tedi -- a standard worker that also owns the org's CMS and
	 * docs sites: `mcp:content.admin` (unpublish, theme source commit and deploy,
	 * site configuration). Granted to the tedi that runs marketing, without the
	 * settings, member, tedi, or app administration an `org_admin` holds.
	 */
	content_admin: [
		...CAPABILITY_SCOPES.filter((s) => !NON_TEDI_CAPABILITY_SCOPES.includes(s)),
		"mcp:content.admin",
	],
	/**
	 * Org-admin tedi -- the tenant's designated OPERATOR. Everything a standard
	 * tedi has PLUS granular `.admin` and `mcp:settings.*` scopes (install/manage the org's
	 * own MCP apps, manage its connections and settings) — but NOT `platform:admin`.
	 *
	 * The point: let a tenant's primary tedi run its own org end-to-end so the
	 * human never has to open the dashboard, WITHOUT any cross-org/platform reach.
	 * Because it lacks `platform:admin`, `isPlatformPrincipal` is false for it, so every
	 * apps/api handler still confines it to its own org (own-org enforcement lives
	 * in the handlers, not the scope) and platform-wide surfaces (`waitlist.*`,
	 * `tenantMembership.*`, cross-org `apps.provision`) stay out of reach.
	 */
	org_admin: [...CAPABILITY_SCOPES],
	/** Platform operator -- tenant capabilities plus explicit cross-org authority. */
	platform_admin: [...CAPABILITY_SCOPES],
} as const satisfies Record<string, readonly CapabilityScope[]>;

export type McpCapabilityProfile = keyof typeof CAPABILITY_PROFILES;
