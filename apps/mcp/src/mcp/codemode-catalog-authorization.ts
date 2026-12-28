import { PLATFORM_OPERATOR_SCOPE } from "@tedix/mcp-shared/auth/scopes";
import { evaluateMcpToolScopeAuthorization } from "./codemode-auth";
import {
	type CatalogPageEntry,
	type CatalogToolEntry,
	projectedToolIdentity,
} from "./codemode-catalog-entries";
import {
	CONNECT_PLATFORM_NAMESPACE,
	connectPlatformMounts,
} from "./codemode-connect-platform";
import { hasPlatformMcpScope } from "./handler-caller-scope";
import { hasNoFundsRestriction, isNoFundsToolDenied } from "./no-funds-policy";
import type { createNativeDescriptorLookup } from "./registration/bootstrap";
import { retiredAliasOf } from "./retired-tool-alias-marker";
import type { ServerContext } from "./server-context";
import { asRecord } from "@tedix/api-contract/utils/is-record";

/**
 * Prefer the request's hosting organization, which also scopes skill listing.
 * Without it, map the login tenant through the verified multi-org grant to
 * the D1 organization id recorded on mounted tools.
 */
export function currentCatalogOrganizationId(
	serverCtx: Pick<ServerContext, "callerIdentity" | "app">,
): string | undefined {
	if (serverCtx.app?.organizationId) return serverCtx.app.organizationId;
	const caller = serverCtx.callerIdentity?.organizationId;
	const match = caller
		? serverCtx.callerIdentity?.verifiedMultiOrgOrganizations?.find(
				(org) =>
					org.organizationId === caller || org.descopeTenantId === caller,
			)
		: undefined;
	return match?.organizationId || caller;
}

/**
 * On a multi-organization surface, the caller's current organization wins ties:
 * within each run of equally relevant rows its rows come first. Relevance still
 * decides across runs, so an exact match in another selected organization is
 * never pushed behind weaker rows of the current one. Rows that belong to no
 * particular organization stay with the rest. Recorded skill rows are listed
 * for the caller's organization, so they count as current.
 */
export function currentOrganizationFirst(
	entries: CatalogPageEntry[],
	namespaceOrganizations: ReadonlyMap<string, string>,
	currentOrganizationId: string | undefined,
): CatalogPageEntry[] {
	if (!currentOrganizationId || namespaceOrganizations.size === 0) {
		return entries;
	}
	const isCurrent = (entry: CatalogPageEntry) =>
		entry.namespace === "skills" ||
		namespaceOrganizations.get(entry.namespace) === currentOrganizationId;
	const ordered: CatalogPageEntry[] = [];
	for (let start = 0; start < entries.length;) {
		let end = start + 1;
		while (
			end < entries.length &&
			entries[end]!.score === entries[start]!.score
		)
			end++;
		const run = entries.slice(start, end);
		ordered.push(
			...run.filter(isCurrent),
			...run.filter((entry) => !isCurrent(entry)),
		);
		start = end;
	}
	return ordered;
}

type CatalogAuthorization =
	| { authorized: true }
	| {
			authorized: false;
			requiredScopes: string[];
			missingScopes: string[];
			scopeMappingMissing?: true;
	  };

export type CallerCatalogState = {
	serverCtx: Pick<ServerContext, "callerIdentity" | "appMetadata">;
	tool: Parameters<ReturnType<typeof createNativeDescriptorLookup>>[0];
	namespace: string;
	describeNativeTool: ReturnType<typeof createNativeDescriptorLookup>;
	native?: ReturnType<ReturnType<typeof createNativeDescriptorLookup>>;
	authorization?: CatalogAuthorization;
};
export const CALLER_CATALOG_STATE = Symbol("callerCatalogState");
export type CallerCatalogEntry = CatalogToolEntry & {
	[CALLER_CATALOG_STATE]: CallerCatalogState;
};

function catalogAuthorization(state: CallerCatalogState): CatalogAuthorization {
	if (state.authorization) return state.authorization;
	try {
		const decision = evaluateMcpToolScopeAuthorization(
			state.serverCtx,
			state.tool,
			state.namespace,
		);
		state.authorization = decision.authorized
			? { authorized: true }
			: {
					authorized: false,
					requiredScopes: decision.requiredScopes,
					missingScopes: decision.missingScopes,
				};
	} catch (error) {
		if (
			!(error instanceof Error) ||
			!error.message.startsWith("Missing MCP capability mapping for tool:")
		)
			throw error;
		// Unclassified rows remain discoverable but never executable.
		state.authorization = {
			authorized: false,
			requiredScopes: [],
			missingScopes: [],
			scopeMappingMissing: true,
		};
	}
	return state.authorization;
}

/**
 * Tenant callers cannot obtain platform administration through consent or
 * approval, so its tools stay out of their discovery. Calls still reach the
 * normal scope gate.
 */
export function needsPlatformOperatorScope(state: CallerCatalogState): boolean {
	if (hasPlatformMcpScope(state.serverCtx.callerIdentity)) return false;
	const decision = catalogAuthorization(state);
	return (
		!decision.authorized &&
		decision.missingScopes.includes(PLATFORM_OPERATOR_SCOPE)
	);
}

// Own enumerable getters preserve wire shapes while sharing functions across
// catalog rows. Caller decisions live only on each request's private row.
export const CALLER_CATALOG_PROPERTIES = {
	native: {
		enumerable: true,
		configurable: true,
		get(this: CallerCatalogEntry) {
			const state = this[CALLER_CATALOG_STATE];
			return (
				(state.native ??= state.describeNativeTool(state.tool)) ?? undefined
			);
		},
	},
	authorized: {
		enumerable: true,
		configurable: true,
		get(this: CallerCatalogEntry) {
			return catalogAuthorization(this[CALLER_CATALOG_STATE]).authorized;
		},
	},
	requiredScopes: {
		enumerable: true,
		configurable: true,
		get(this: CallerCatalogEntry) {
			const decision = catalogAuthorization(this[CALLER_CATALOG_STATE]);
			return "requiredScopes" in decision ? decision.requiredScopes : undefined;
		},
	},
	missingScopes: {
		enumerable: true,
		configurable: true,
		get(this: CallerCatalogEntry) {
			const decision = catalogAuthorization(this[CALLER_CATALOG_STATE]);
			return "missingScopes" in decision ? decision.missingScopes : undefined;
		},
	},
	scopeMappingMissing: {
		enumerable: true,
		configurable: true,
		get(this: CallerCatalogEntry) {
			const decision = catalogAuthorization(this[CALLER_CATALOG_STATE]);
			return "scopeMappingMissing" in decision
				? decision.scopeMappingMissing
				: undefined;
		},
	},
} satisfies PropertyDescriptorMap;

export function* catalogToolRows(
	serverCtx: Pick<
		ServerContext,
		"appSlug" | "connectionAppSlug" | "loadedTools"
	>,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
	platformMounts: ReturnType<typeof connectPlatformMounts>,
) {
	const connectionRestricted = hasNoFundsRestriction(serverCtx);
	for (const [toolId, tool] of serverCtx.loadedTools) {
		const identity = projectedToolIdentity(toolId, tool, namespaceOverrides);
		if (collisionKeys.has(identity.ownerKey)) continue;
		const toolOrganizationId = asRecord(tool.config)?._multiOrgOrganizationId;
		yield {
			toolId,
			tool,
			...identity,
			toolOrganizationId,
			platformAlias:
				Boolean(toolOrganizationId) &&
				platformMounts?.byNamespace.get(identity.namespace) ===
					toolOrganizationId,
			policyHidden: connectionRestricted && isNoFundsToolDenied(tool),
			retiredAlias: retiredAliasOf(tool) !== undefined,
		};
	}
}

/** Read current public tool names without constructing discovery descriptors. */
export function catalogToolCallables(
	serverCtx: ServerContext,
	namespaceOverrides: Record<string, string> | undefined,
	collisionKeys: ReadonlySet<string>,
): string[] {
	const callables = new Set<string>();
	for (const row of catalogToolRows(
		serverCtx,
		namespaceOverrides,
		collisionKeys,
		connectPlatformMounts(serverCtx),
	)) {
		if (row.policyHidden || row.retiredAlias) continue;
		callables.add(
			row.platformAlias
				? `${CONNECT_PLATFORM_NAMESPACE}.${row.safeName}`
				: row.ownerKey,
		);
	}
	return [...callables];
}
