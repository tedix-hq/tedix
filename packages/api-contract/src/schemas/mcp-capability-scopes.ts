import { DOCS_TOOL_SCOPES } from "../contracts/docs-tool-scopes";
import {
	CATALOG_ACCESS_LEVEL_OVERRIDES,
	CATALOG_EXACT_TOOL_RULES,
	CATALOG_PREFIX_RULES,
	EXACT_AGGREGATE_ACCESS_LEVEL_OVERRIDES,
	EXACT_AGGREGATE_TOOL_RULES,
} from "./mcp-capability-scopes-catalog";
import {
	OS_ACCESS_LEVEL_OVERRIDES,
	OS_EXACT_TOOL_RULES,
	OS_PREFIX_RULES,
} from "./mcp-capability-scopes-os";
import {
	WORK_ACCESS_LEVEL_OVERRIDES,
	WORK_EXACT_TOOL_RULES,
	WORK_PREFIX_RULES,
} from "./mcp-capability-scopes-work";

/**
 * MCP Capability Scope Mapping
 *
 * Maps tool name prefixes to granular domain.read/write/admin capability
 * scopes used for Descope policy configuration.
 * Capability scopes are coarser-grained than per-tool `mcp:<tool.name>`
 * scopes — they group related tools so a single Descope policy can grant
 * access to a whole category.
 *
 * The `generateToolScopes()` helper drafts a D1-ready `toolScopes` mapping
 * (`mcpConfig.toolScopes`) from tool NAMES alone. It is an authoring aid for a
 * first draft, never a description of what an app enforces: the edge resolves
 * scopes with `resolveMcpToolRequiredScopes` (packages/mcp-shared), where the name
 * mapping below is the LAST fallback, after per-app `toolScopes`,
 * `enforcePolicies` mode, dangerous-tool promotion, and namespace fallbacks.
 * Report enforcement with the resolver; use these helpers only to draft.
 *
 * =============================================================================
 * ACTIVATION CHECKLIST
 * =============================================================================
 *
 * The scope enforcement pipeline is code-complete. To activate for an app:
 *
 * Step 1 — See what the app enforces today
 *   Call POST /rpc/mcp-server/{appId}/mcp-server/preview-tool-scopes for the
 *   target app.
 *   It reports the scopes the edge resolves for `tools/list` and `tools/call`,
 *   so tools grouped under `(none)` are the candidates to close. Verify before
 *   acting on an app that has never had a `toolScopes` key: Code Mode's inner
 *   gate resolves with `fallbackOnAuthenticatedAuthMode: true` and can enforce a
 *   namespace fallback the preview shows as `(none)`.
 *
 * Step 2 — Create Descope policies in the Descope Console
 *   a) Platform Admin policy  → grant platform:admin on a separate operator client
 *   b) Org Member policy      → prefer read-only granular scopes such as
 *                               mcp:apps.read, mcp:catalog.read,
 *                               mcp:observe.read
 *   c) Org Admin policy       → grant write/admin scopes for the org-owned
 *                               capabilities the admin should operate
 *   d) Tedi Agent policy      → grant worker scopes based on its D1 capability
 *                               profile; never grant platform authority by default
 *   Add `connections.execute` only to callers that invoke a connected provider.
 *   Credential retrieval stays internal. Descope manages identity scopes separately; do not
 *   add `profile` or `email` to every capability policy by rote.
 *
 *   IMPORTANT — gate condition: use `user.tenantIds CONTAINS "<tenantId>"`,
 *   NOT `user.roles CONTAINS "<role>"`. The inbound-app consent flow does
 *   not establish a tenant context, so `user.roles` is empty (`{}`) and any
 *   roles-only policy will silently deny with "CreateConsentPoliciesDenied".
 *   See docs/engineering/platform/auth.md "MCP and AIH" for the consent-flow rules.
 *
 *   Also: the Resource's User Consent Flow must be
 *   `inbound-apps-multi-org-consent`; it preselects the tenant the CLI binds
 *   before authorization. The separate Client
 *   Registration Flow assesses DCR and CIMD clients and must not be confused
 *   with the User Consent Flow. Current AIH policies are Console-managed.
 *
 * Step 3 — Populate toolScopes in D1
 *   Use the preview endpoint output and write the chosen mapping to D1:
 *   { "toolScopes": { "<toolName>": ["mcp:<capability>"], ... } }
 *   Use `toolScopes` for broad compatibility, or `granularToolScopes` once
 *   the matching Descope scopes and policies have been registered.
 *
 * Step 4 — Enable enforcement
 *   Set in apps.metadata.mcpConfig:
 *   { "enforcePolicies": false, "authMode": "authenticated", "toolScopes": {...} }
 *   Note: keep enforcePolicies false to use capability scopes (D1 toolScopes path),
 *   not the per-tool mcp:<tool.name> policy path. Set authMode: "authenticated"
 *   so unauthenticated requests are blocked at the edge before tool dispatch.
 *
 * Step 5 — Test with a non-admin user
 *   Obtain a resource-bound token. Attempt to call a tool in each capability
 *   group. Verify the edge returns 403 for missing-scope calls and 200 for
 *   permitted ones. Check WWW-Authenticate headers carry the right scope names.
 *
 * =============================================================================
 */

/**
 * Broad capability scopes and their human-readable descriptions.
 * These are registered in Descope and assigned to Descope policies.
 */
export const MCP_CAPABILITY_SCOPES = {
	"mcp:tedis": "Manage your tedis",
	"mcp:apps": "Manage apps",
	"mcp:memory": "See and change what tedis remember",
	"mcp:skills": "Manage and run your organization's skills",
	"mcp:content": "Manage content & blog",
	"mcp:catalog": "Browse the app catalog and publish to it",
	"mcp:observe": "View activity, the audit log and usage",
	"mcp:messaging": "Send messages to tedis",
	"mcp:settings":
		"Manage your organization's settings, members and connections",
	"mcp:work": "Work on tasks and their supporting records",
} as const;

export type McpCapabilityScopeName = keyof typeof MCP_CAPABILITY_SCOPES;

export const MCP_GRANULAR_CAPABILITY_SCOPES = {
	"mcp:tedis.read": "View tedis",
	"mcp:tedis.write": "Create, change and run tedis",
	"mcp:tedis.admin": "Retire tedis and make other high-risk changes to them",
	"mcp:apps.read": "View apps, their tools and how they are set up",
	"mcp:apps.write": "Create and change apps and tools",
	"mcp:apps.admin":
		"Delete apps, replace their credentials and change their security",
	"mcp:memory.read": "Read what tedis remember and why they decided something",
	"mcp:memory.write":
		"Add to what tedis remember and why they decided something",
	"mcp:memory.admin": "Delete what tedis remember or change how it is kept",
	"mcp:skills.read": "Read your organization's skills and their runs",
	"mcp:skills.write":
		"Create, change, check and run your organization's skills",
	"mcp:skills.admin": "Delete, repair or turn on your organization's skills",
	"mcp:content.read": "Read website content",
	"mcp:content.write": "Create and change website content",
	"mcp:content.admin": "Delete website content or change its security",
	"mcp:catalog.read": "Browse the app catalog",
	"mcp:catalog.write": "Publish apps to the catalog and update them",
	"mcp:catalog.admin": "Delete or manage apps in the catalog",
	"mcp:observe.read": "View activity, the audit log, usage and health",
	"mcp:observe.write": "Run health checks",
	"mcp:observe.admin": "Delete activity records or change what is recorded",
	"mcp:messaging.read": "Read messages and approvals",
	"mcp:messaging.write": "Send messages and ask for approvals",
	"mcp:messaging.admin": "Manage all messages and approvals",
	"mcp:billing.read": "View your organization's billing and what agents used",
	"mcp:settings.read":
		"View your organization's settings, members and connections",
	"mcp:settings.write":
		"Change your organization's settings, invite members and manage connections",
	"mcp:settings.admin":
		"Remove members, delete connections and change your organization's security",
	"mcp:work.read": "Read tasks, their runs and their supporting records",
	"mcp:work.write": "Create tasks, work on them and add supporting records",
	"mcp:work.admin": "Accept, cancel, review and complete tasks",
} as const;

export type McpGranularCapabilityScopeName =
	keyof typeof MCP_GRANULAR_CAPABILITY_SCOPES;

// =============================================================================
// PREFIX-TO-CAPABILITY MAPPING
// =============================================================================

const DOCS_SCOPES_BY_TOOL = new Map(Object.entries(DOCS_TOOL_SCOPES));

const EXACT_TOOL_RULES: Record<string, McpCapabilityScopeName> = {
	...OS_EXACT_TOOL_RULES,
	...WORK_EXACT_TOOL_RULES,
	...CATALOG_EXACT_TOOL_RULES,
};

const PREFIX_RULES: Array<{ prefix: string; scope: McpCapabilityScopeName }> = [
	...OS_PREFIX_RULES,
	...CATALOG_PREFIX_RULES,
	...WORK_PREFIX_RULES,
];

const ACCESS_LEVEL_OVERRIDES: Record<string, ToolAccessLevel> = {
	...OS_ACCESS_LEVEL_OVERRIDES,
	...WORK_ACCESS_LEVEL_OVERRIDES,
	...CATALOG_ACCESS_LEVEL_OVERRIDES,
};

/**
 * Workstation tool names that carry NO domain of their own.
 *
 * The tedi runtime registers these on its own MCP server unprefixed
 * (`apps/tedi-runtime/src/mcp-mount.ts`), where "read" unambiguously means
 * "read a file on this tedi's workstation" and {@link EXACT_TOOL_RULES} maps it
 * to `mcp:tedis`. Reached through an aggregate prefix the name proves nothing:
 * `third_party__read` is not this tedi's workstation. Scope resolution must
 * therefore consult these names only for an UNPREFIXED tool id and otherwise
 * fall through to the namespace, which fails closed when the namespace is
 * unknown.
 *
 * Distinctive workstation names (`open_computer`, `read_execution`,
 * `repo_commit`, `artifact_read_file`) are deliberately absent: they cannot
 * collide with another surface's tool, so they stay resolvable either way.
 */
export const DOMAINLESS_WORKSTATION_TOOL_NAMES: ReadonlySet<string> = new Set([
	"run_computer_command",
	"list_computer_directory",
	"search_computer_files",
	"exec",
	"read",
	"write",
	"edit",
	"delete",
	"ls",
	"find",
	"grep",
	"code_search",
]);

const WORK_TOOL_RE =
	/(?:^|_)(?:work_item|work_attempt|work_evidence|work_approval|work_resource|work_budget)(?:_|$)/;

const DANGEROUS_TOOL_NAME_RE =
	/(^|[_.:/-])(clear|delete|destroy|disable|drop|purge|remove|reset|revoke|rotate|truncate|wipe)([_.:/-]|$)/i;

const WRITE_TOOL_NAME_RE =
	/(^|[_.:/-])(add|approve|assign|complete|configure|connect|create|generate|grant|import|ingest|install|invite|message|patch|provision|publish|refresh|repair|restart|schedule|send|set|store|sync|test|trigger|update|upsert|wake|write)([_.:/-]|$)/i;

const READ_TOOL_NAME_RE =
	/(^|[_.:/-])(analyze|ask|check|fetch|find|get|health|inspect|list|load|preview|query|read|resolve|search|status|stats|summary|validate)([_.:/-]|$)/i;

export type ToolAccessLevel = "read" | "write" | "admin";

export interface ToolScopeHints {
	readOnlyHint?: boolean;
	destructiveHint?: boolean;
	idempotentHint?: boolean;
	openWorldHint?: boolean;
}

function stripAggregatePrefix(toolName: string): string {
	const separator = toolName.indexOf("__");
	return separator === -1 ? toolName : toolName.slice(separator + 2);
}

/**
 * Map a single tool name to its capability scope.
 *
 * Performs prefix matching using the ordered rule table. Unknown tools throw
 * until explicitly categorised; callers must fail closed without collapsing a
 * configuration error into a usable authority grant.
 *
 * @example
 * toolToCapabilityScope("tedi_list")          // "mcp:tedis"
 * toolToCapabilityScope("app_create")         // "mcp:apps"
 * toolToCapabilityScope("memory_store_fact")  // "mcp:memory"
 * toolToCapabilityScope("unknown_tool_xyz")   // throws
 */
export function toolToCapabilityScope(
	toolName: string,
): McpCapabilityScopeName {
	const scope = findToolCapabilityScope(toolName);
	if (scope) return scope;
	throw new Error(`Missing MCP capability mapping for tool: ${toolName}`);
}

/** Look up a name rule when the caller can still try a namespace fallback. */
export function findToolCapabilityScope(
	toolName: string,
): McpCapabilityScopeName | undefined {
	const aggregateExactScope = EXACT_AGGREGATE_TOOL_RULES[toolName];
	if (aggregateExactScope) return aggregateExactScope;
	const normalizedToolName = stripAggregatePrefix(toolName);
	if (DOCS_SCOPES_BY_TOOL.has(normalizedToolName)) return "mcp:content";
	const exactScope = EXACT_TOOL_RULES[normalizedToolName];
	if (exactScope) return exactScope;
	if (WORK_TOOL_RE.test(normalizedToolName)) return "mcp:work";

	for (const rule of PREFIX_RULES) {
		if (normalizedToolName.startsWith(rule.prefix)) {
			return rule.scope;
		}
	}
	return undefined;
}

export function toolToAccessLevel(
	toolName: string,
	hints?: ToolScopeHints | null,
): ToolAccessLevel {
	const aggregateExactOverride =
		EXACT_AGGREGATE_ACCESS_LEVEL_OVERRIDES[toolName];
	if (aggregateExactOverride) return aggregateExactOverride;
	const normalizedToolName = stripAggregatePrefix(toolName);
	const accessLevelOverride = ACCESS_LEVEL_OVERRIDES[normalizedToolName];
	if (accessLevelOverride) return accessLevelOverride;
	if (hints?.destructiveHint === true) return "admin";
	const docsScope = DOCS_SCOPES_BY_TOOL.get(normalizedToolName);
	if (docsScope) {
		if (docsScope === "mcp:content.admin") return "admin";
		return docsScope === "mcp:content.write" ? "write" : "read";
	}
	if (DANGEROUS_TOOL_NAME_RE.test(normalizedToolName)) return "admin";
	if (hints?.readOnlyHint === true) return "read";
	if (hints?.readOnlyHint === false) return "write";
	if (WRITE_TOOL_NAME_RE.test(normalizedToolName)) return "write";
	if (READ_TOOL_NAME_RE.test(normalizedToolName)) return "read";
	return "admin";
}

/**
 * True when a tool is EXPLICITLY marked admin-tier in `ACCESS_LEVEL_OVERRIDES`
 * (`promote_skill`, `quarantine_skill_proposal`, `revoke_skill_run`) — the
 * deliberate governance operations, NOT the heuristic "unknown verb → admin"
 * fallback that `toolToAccessLevel` also returns "admin" for.
 *
 * The MCP edge uses this to lift these tools above their broad capability scope
 * in the coarse (`enforcePolicies: false`) path. There a per-tool
 * `<namespace>.admin` scope cannot gate anything: `hasScope` treats the broad
 * parent scope (e.g. `mcp:skills`, which every tedi profile holds) as
 * satisfying its `.admin` child, so an admin-marked tool that resolves to its
 * broad capability is reachable by every worker. Callers pair this with a scope
 * only admin/operator profiles hold (`mcp:settings`) to realise the intended
 * admin tier.
 */
export function isAdminAccessLevelOverrideTool(toolName: string): boolean {
	const normalizedToolName = stripAggregatePrefix(toolName);
	return ACCESS_LEVEL_OVERRIDES[normalizedToolName] === "admin";
}

export function toolToGranularCapabilityScope(
	toolName: string,
	hints?: ToolScopeHints | null,
): McpGranularCapabilityScopeName {
	const broadScope = toolToCapabilityScope(toolName);
	const accessLevel = toolToAccessLevel(toolName, hints);
	return `${broadScope}.${accessLevel}` as McpGranularCapabilityScopeName;
}

/**
 * Generate the D1-ready `toolScopes` mapping for a list of tool names.
 *
 * Returns `Record<toolName, [capabilityScope]>` — the format expected by
 * `apps.metadata.mcpConfig.toolScopes`. Each tool maps to a single-element
 * array so the edge layer's `extractRequiredScopes()` can do an O(1) lookup.
 *
 * @example
 * generateToolScopes(["tedi_list", "app_create", "unknown_xyz"])
 * // {
 * //   "tedi_list":    ["mcp:tedis"],
 * //   "app_create":   ["mcp:apps"],
 * //   "unknown_xyz":  ["platform:admin"],
 * // }
 */
export function generateToolScopes(
	toolNames: string[],
): Record<string, string[]> {
	const result: Record<string, string[]> = {};
	for (const name of toolNames) {
		result[name] = [toolToCapabilityScope(name)];
	}
	return result;
}

export function generateGranularToolScopes(
	tools: Array<{ toolId: string; annotations?: ToolScopeHints | null }>,
): Record<string, string[]> {
	const result: Record<string, string[]> = {};
	for (const tool of tools) {
		result[tool.toolId] = [
			toolToGranularCapabilityScope(tool.toolId, tool.annotations),
		];
	}
	return result;
}

/**
 * Group tool names by their assigned capability scope.
 *
 * Useful for reviewing the mapping before writing it to D1 — the preview
 * endpoint returns this grouped view so operators can verify categorisation.
 *
 * @example
 * groupToolsByCapabilityScope(["tedi_list", "app_create"])
 * // {
 * //   "mcp:tedis": ["tedi_list"],
 * //   "mcp:apps":  ["app_create"],
 * // }
 */
export function groupToolsByCapabilityScope(
	toolNames: string[],
): Partial<Record<McpCapabilityScopeName, string[]>> {
	const groups: Partial<Record<McpCapabilityScopeName, string[]>> = {};
	for (const name of toolNames) {
		const scope = toolToCapabilityScope(name);
		if (!groups[scope]) {
			groups[scope] = [];
		}
		groups[scope].push(name);
	}
	return groups;
}

export function groupToolsByGranularCapabilityScope(
	tools: Array<{ toolId: string; annotations?: ToolScopeHints | null }>,
): Partial<Record<McpGranularCapabilityScopeName, string[]>> {
	const groups: Partial<Record<McpGranularCapabilityScopeName, string[]>> = {};
	for (const tool of tools) {
		const scope = toolToGranularCapabilityScope(tool.toolId, tool.annotations);
		if (!groups[scope]) {
			groups[scope] = [];
		}
		groups[scope].push(tool.toolId);
	}
	return groups;
}
