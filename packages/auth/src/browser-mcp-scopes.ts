/**
 * Explicit, versioned human-permission -> browser MCP capability policy.
 *
 * This is deliberately not a role mapping: the API evaluates every entry
 * through `userHoldsPermission`, the same tenant-aware predicate its guards
 * use. A browser session receives only these named tenant capabilities, never
 * a wildcard, and the MCP edge still resolves the exact scopes required by
 * each tool on every call. The Team page applies the same policy to a member's
 * role grants and saved overrides to show which scopes they hold.
 */

import type { McpGranularCapabilityScopeName } from "@tedix/api-contract/schemas/mcp-capability-scopes";
import type { Permission } from "./rbac-definitions";

export const BROWSER_MCP_POLICY_VERSION = 1;

export const BROWSER_MCP_PERMISSION_POLICY = {
	"mcp:tedis.read": ["tedis:read"],
	"mcp:tedis.write": ["tedis:update", "tedis:create"],
	"mcp:apps.read": ["apps:read"],
	"mcp:apps.write": ["apps:update", "apps:create"],
	"mcp:memory.read": ["tedis:read"],
	"mcp:memory.write": ["tedis:update"],
	"mcp:memory.admin": ["os:approve", "settings:manage"],
	"mcp:skills.read": ["tedis:read"],
	"mcp:skills.write": ["tedis:update"],
	"mcp:content.read": ["apps:read"],
	"mcp:content.write": ["apps:update"],
	"mcp:catalog.read": ["apps:read"],
	"mcp:catalog.write": ["apps:update", "catalog:manage"],
	"mcp:observe.read": ["analytics:read"],
	"mcp:messaging.read": ["tedis:read"],
	"mcp:messaging.write": ["tedis:update"],
	"mcp:settings.read": ["settings:manage"],
	"mcp:settings.write": ["settings:manage"],
	"mcp:settings.admin": ["settings:manage"],
	"mcp:work.read": ["os:read", "settings:manage"],
	"mcp:work.write": ["os:author", "os:run", "settings:manage"],
	"mcp:work.admin": ["os:admin", "os:approve", "settings:manage"],
} as const satisfies Partial<
	Record<McpGranularCapabilityScopeName, readonly Permission[]>
>;

/** The browser MCP scopes granted to someone holding the given permissions. */
export function browserMcpScopes(
	holds: (permission: Permission) => boolean,
): McpGranularCapabilityScopeName[] {
	return Object.entries(BROWSER_MCP_PERMISSION_POLICY)
		.filter(([, permissions]) => permissions.some(holds))
		.map(([scope]) => scope as McpGranularCapabilityScopeName);
}
