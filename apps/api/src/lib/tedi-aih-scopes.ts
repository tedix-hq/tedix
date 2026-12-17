import type { TediAppAssignmentRole } from "@tedix/api-contract/schemas/tedi-app-assignments";
import type { McpServerApprovedScopes } from "@tedix/auth/aih-client";
import {
	PLATFORM_SCOPES,
	resolveTediScopes,
	TEDI_MCP_SCOPES,
} from "@tedix/auth/app-assignment-policy";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import type { App } from "@tedix/db/schema/apps";

const OBSERVER_SCOPES = [
	"mcp:catalog.read",
	"mcp:observe.read",
	"connections.read",
] as const;
const LEGACY_CAPABILITY_SCOPE_RE =
	/^mcp:(tedis|apps|memory|skills|content|catalog|observe|messaging|settings)$/;
const TEDI_OPERATOR_SCOPES = ["tedi:admin"] as const;
const TEDI_OBSERVER_SCOPES = TEDI_MCP_SCOPES.filter((scope) =>
	scope.endsWith(".read"),
);
const AGGREGATE_TEDI_WORK_SCOPES = ["mcp:work.read", "mcp:work.write"] as const;

export function getDescopeMcpResourceId(app: App): string | null {
	const metadata = getAppMetadataJson(app);
	const mcpConfig = metadata?.mcpConfig as Record<string, unknown> | undefined;
	const value = mcpConfig?.descopeResourceId;
	return typeof value === "string" && value.trim() ? value : null;
}

export function normalizeScopes(
	scopes: readonly string[] | null | undefined,
): string[] {
	return [...new Set(scopes ?? [])].filter(Boolean).sort();
}

export function scopesEqual(
	left: readonly string[] | null | undefined,
	right: readonly string[] | null | undefined,
): boolean {
	const a = normalizeScopes(left);
	const b = normalizeScopes(right);
	return a.length === b.length && a.every((scope, index) => scope === b[index]);
}

export function diffScopes(params: {
	expected: readonly string[];
	actual: readonly string[];
}) {
	const actualSet = new Set(params.actual);
	const expectedSet = new Set(params.expected);
	return {
		missingScopes: params.expected.filter((scope) => !actualSet.has(scope)),
		extraScopes: params.actual.filter((scope) => !expectedSet.has(scope)),
	};
}

// Keys are ignored here: every mcp:* value under any toolScopes key joins the
// Tedi credential allowlist for this app. A key that matches no tool is still
// live config. Clearing toolScopes on a connected aggregate leaves only
// connection scopes.
function getConfiguredAppMcpScopes(app: {
	metadata?: unknown;
}): Set<string> | null {
	const metadata = getAppMetadataJson(app);
	const mcpConfig = metadata?.mcpConfig as Record<string, unknown> | undefined;
	const toolScopes = mcpConfig?.toolScopes;
	if (
		!toolScopes ||
		typeof toolScopes !== "object" ||
		Array.isArray(toolScopes)
	) {
		return null;
	}

	const scopes = new Set<string>();
	for (const value of Object.values(toolScopes)) {
		if (!Array.isArray(value)) continue;
		for (const scope of value) {
			if (typeof scope === "string" && scope.startsWith("mcp:")) {
				if (LEGACY_CAPABILITY_SCOPE_RE.test(scope)) {
					scopes.add(`${scope}.read`);
					scopes.add(`${scope}.write`);
					scopes.add(`${scope}.admin`);
				} else {
					scopes.add(scope);
				}
			}
		}
	}

	// aggregateTedis mounts the Work lifecycle bridge in the MCP Worker even
	// though those tools are not persisted in this app's toolScopes metadata.
	// Admit the same scopes when minting the assigned Tedi's AIH credential so
	// designated reviewers can read and decide evidence under their own identity.
	if (
		Array.isArray(mcpConfig?.aggregateTedis) &&
		mcpConfig.aggregateTedis.some(
			(entry) =>
				entry !== null &&
				typeof entry === "object" &&
				!Array.isArray(entry) &&
				(entry as Record<string, unknown>).surface !== "collaboration",
		)
	) {
		for (const scope of AGGREGATE_TEDI_WORK_SCOPES) scopes.add(scope);
	}
	return scopes.size > 0 ? scopes : null;
}

function isConnectedAggregateApp(app: { metadata?: unknown }): boolean {
	const metadata = getAppMetadataJson(app);
	const mcpConfig = metadata?.mcpConfig as Record<string, unknown> | undefined;
	const aggregateApps = mcpConfig?.aggregateApps;
	if (!Array.isArray(aggregateApps) || aggregateApps.length === 0) return false;

	const rootProvider =
		typeof mcpConfig?.connectionProviderId === "string" &&
		mcpConfig.connectionProviderId.trim().length > 0;
	return aggregateApps.every((entry) => {
		if (!entry || typeof entry !== "object" || Array.isArray(entry))
			return false;
		const provider = (entry as Record<string, unknown>).connectionProviderId;
		return (
			rootProvider ||
			(typeof provider === "string" && provider.trim().length > 0)
		);
	});
}

function constrainToConfiguredAppScopes(
	app: { metadata?: unknown },
	scopes: readonly string[],
) {
	const configuredScopes = getConfiguredAppMcpScopes(app);
	const platformScopes = new Set<string>(PLATFORM_SCOPES);
	if (!configuredScopes) {
		return isConnectedAggregateApp(app)
			? scopes.filter((scope) => platformScopes.has(scope))
			: scopes;
	}
	return scopes.filter(
		(scope) => platformScopes.has(scope) || configuredScopes.has(scope),
	);
}

function isTediMcpBridgeApp(app: { metadata?: unknown }): boolean {
	const metadata = getAppMetadataJson(app);
	const mcpConfig = metadata?.mcpConfig as Record<string, unknown> | undefined;
	const upstreamMcpUrl = mcpConfig?.upstreamMcpUrl;
	if (typeof upstreamMcpUrl !== "string" || !upstreamMcpUrl.trim()) {
		return false;
	}

	try {
		const hostname = new URL(upstreamMcpUrl).hostname;
		return (
			hostname === "tedi.tedix.dev" ||
			hostname.endsWith(".tedi.tedix.dev") ||
			hostname.endsWith(".tedi.tedix.tech")
		);
	} catch {
		return false;
	}
}

/**
 * Is moving a tedi from `previousProfile` to `nextProfile` a capability
 * DOWNGRADE — i.e. does the next profile grant STRICTLY FEWER scopes than the
 * previous one? True when at least one scope the previous profile held is no
 * longer granted by the next profile (e.g. `org_admin` → `standard` drops
 * `mcp:settings`; `platform_admin` → `org_admin` drops `platform:admin`).
 *
 * A downgrade is the security-critical direction: the tedi's managed AIH M2M
 * clients must shed the removed scopes, so this must propagate reliably rather
 * than best-effort. An upgrade or lateral/no-op change returns false — those
 * only add scope (or none) and the live D1 profile already governs the edge, so
 * their re-sync can stay best-effort.
 */
export function isTediCapabilityDowngrade(
	previousProfile: string | null | undefined,
	nextProfile: string | null | undefined,
): boolean {
	const nextScopes = new Set(resolveTediScopes(nextProfile));
	return resolveTediScopes(previousProfile).some(
		(scope) => !nextScopes.has(scope),
	);
}

export function resolveTediAihClientScopesForApp(params: {
	app: { metadata?: unknown };
	role: TediAppAssignmentRole;
	tedi: { mcpCapabilityProfile?: string | null };
}): string[] {
	if (isTediMcpBridgeApp(params.app)) {
		const scopes =
			params.role === "observer"
				? TEDI_OBSERVER_SCOPES
				: [
						...TEDI_OPERATOR_SCOPES,
						...resolveTediScopes(params.tedi.mcpCapabilityProfile),
					];
		return [...new Set<string>(scopes)].sort();
	}

	const scopes: readonly string[] =
		params.role === "observer"
			? OBSERVER_SCOPES
			: resolveTediScopes(params.tedi.mcpCapabilityProfile);
	return [
		...new Set<string>(constrainToConfiguredAppScopes(params.app, scopes)),
	].sort();
}

export function constrainToApprovedMcpServerScopes(
	scopes: readonly string[],
	approvedScopes: McpServerApprovedScopes | null | undefined,
): string[] {
	const approved = new Set<string>();
	for (const value of Object.values(approvedScopes ?? {})) {
		if (!Array.isArray(value)) continue;
		for (const scope of value) {
			if (
				scope &&
				typeof scope === "object" &&
				"name" in scope &&
				typeof scope.name === "string"
			) {
				approved.add(scope.name);
			}
		}
	}
	return scopes.filter((scope) => approved.has(scope));
}
