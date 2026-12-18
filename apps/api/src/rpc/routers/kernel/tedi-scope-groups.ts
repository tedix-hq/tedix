import type { App } from "@tedix/db/schema/apps";
import { resolveTediScopes } from "@tedix/mcp-shared/auth/scopes";

const SCOPE_GROUPS_CAP = 12;

/**
 * Coarse MCP scopes pass through, while granular ones drop the action.
 * A `tedi:<category>.<action>` scope becomes `<category>:<action>`.
 */
function coarsenScope(scope: string): string {
	const mcpGranular = scope.match(
		/^(mcp:[a-z0-9-]+)\.(?:read|write|admin)$/,
	)?.[1];
	if (mcpGranular) return mcpGranular;
	const stripped = scope.startsWith("tedi:")
		? scope.slice("tedi:".length)
		: scope;
	return stripped.replace(".", ":");
}

/** Project a bounded set of planner hints from the profile and assigned apps. */
export function deriveScopeGroups(
	mcpCapabilityProfile: string | null,
	assignedApps: App[],
): string[] {
	const groups = new Set<string>();

	for (const scope of resolveTediScopes(mcpCapabilityProfile)) {
		groups.add(coarsenScope(scope));
	}

	for (const app of assignedApps) {
		const caps = app.metadata?.capabilities;
		if (!caps || typeof caps !== "object") continue;
		if (typeof caps.vertical === "string" && caps.vertical.length > 0) {
			groups.add(caps.vertical);
		}
		for (const [key, value] of Object.entries(caps)) {
			if (key === "vertical") continue;
			if (value === true) {
				groups.add(key);
				continue;
			}
			if (
				value &&
				typeof value === "object" &&
				(value as { enabled?: unknown }).enabled === true
			) {
				groups.add(key);
			}
		}
	}

	return [...groups].slice(0, SCOPE_GROUPS_CAP);
}
