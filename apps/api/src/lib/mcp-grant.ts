import { loadDescopeMcpServer } from "@tedix/auth/aih-mcp-server";
import type { DbClient } from "@tedix/db/client";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import { withTransientD1ReadRetry } from "@tedix/db/utils/d1-retry";
import { ProviderFactsCache } from "./provider-facts-cache";

export interface SelectedMcpOrganization {
	organizationId: string;
	descopeTenantId: string;
	gatewaySlug: string;
}

export type HumanMcpGrantDecision =
	| {
			allowed: true;
			reason: "active";
			organizations: SelectedMcpOrganization[];
			effectiveScopes?: string[];
			allowedTools?: string[] | null;
			/** Set only when the request inherited an existing grant. */
			consentRevision?: string;
	  }
	| {
			allowed: false;
			reason:
				| "provider_consent_missing"
				| "consent_obsolete"
				| "grant_missing"
				| "selection_mismatch"
				| "client_not_registered"
				| "scope_missing"
				| "membership_missing"
				| "client_not_allowed"
				| "grant_store_busy"
				| "provider_timeout"
				| "provider_unavailable";
			organizations: [];
	  };

export function sameCanonicalSet(
	left: readonly string[],
	right: readonly string[],
) {
	return (
		left.length === right.length &&
		new Set(left).size === left.length &&
		new Set(right).size === right.length &&
		left.every((value) => right.includes(value))
	);
}

/** Provider-owned permission names are authoritative; attribute scopes are not capabilities. */
export async function registeredResourceScopes(
	db: DbClient,
	env: CloudflareEnv,
	resource: NonNullable<Awaited<ReturnType<typeof getMcpConsentResource>>>,
	mcpServerId: string,
	resourceUrl?: string,
	deadline?: number,
	resourceOwner?: { resourceUrl: string; resourceUrlOwners: number },
	attempt?: { timeoutMs: number; minAttemptMs: number },
	/** The same read of `mcpServerId`, already started. */
	loadedServer?: ReturnType<typeof loadDescopeMcpServer>,
): Promise<Set<string> | null> {
	const server = await (loadedServer ??
		loadDescopeMcpServer(
			{
				DESCOPE_PROJECT_ID: env.DESCOPE_PROJECT_ID,
				DESCOPE_MANAGEMENT_KEY: env.DESCOPE_MANAGEMENT_KEY!,
				DESCOPE_BASE_URL: env.DESCOPE_BASE_URL,
			},
			mcpServerId,
			{ deadline, ...attempt },
		));
	if (
		server.id !== mcpServerId ||
		server.type !== "mcp" ||
		!Array.isArray(server.audienceWhitelist) ||
		server.audienceWhitelist.length !== 1 ||
		typeof server.audienceWhitelist[0] !== "string"
	)
		return null;
	const audience = server.audienceWhitelist[0];
	if (resourceUrl !== undefined && audience !== resourceUrl) return null;
	if (resourceOwner) {
		if (
			resourceOwner.resourceUrl !== audience ||
			resourceOwner.resourceUrlOwners !== 1
		)
			return null;
	} else {
		const owner = await readGrantState("resource_owner", () =>
			getMcpConsentResource(db, { resourceUrl: audience }),
		);
		if (
			!owner ||
			owner.appId !== resource.appId ||
			owner.organizationId !== resource.organizationId ||
			owner.metadata?.mcpConfig?.descopeResourceId !== mcpServerId
		)
			return null;
	}
	const approved = server.approvedScopes;
	if (!approved || typeof approved !== "object" || Array.isArray(approved))
		return null;
	const names: string[] = [];
	for (const group of [
		approved.permissionsScopes,
		approved.connectionsScopes,
	]) {
		if (group === undefined) continue;
		if (!Array.isArray(group)) return null;
		for (const scope of group) {
			if (
				!scope ||
				typeof scope !== "object" ||
				typeof scope.name !== "string" ||
				!scope.name.trim()
			)
				return null;
			names.push(scope.name);
		}
	}
	return names.length ? new Set(names) : null;
}

export function readGrantState<T>(
	label: string,
	read: () => Promise<T>,
	timeoutMs = 5_000,
): Promise<T> {
	return withTransientD1ReadRetry(`mcp_grant.${label}`, read, {
		delayMs: 150 + Math.floor(Math.random() * 150),
		timeoutMs,
	});
}

/**
 * What the identity provider said about one exact consent: the resource's
 * registered scopes, the verified client registration, the user's live tenants
 * and admin role, and the consent's granted scopes.
 *
 * Every Connect request used to ask the provider four questions. Under many
 * concurrent agents those reads hit the provider's management rate limit, its
 * retries outlived the edge budget, and every lane saw a 503. The answers
 * change rarely, so a complete, successful set is kept for a short time.
 *
 * Only facts are kept, never a decision and never a pending read: each request
 * still judges its own token scopes and tenants against them, and still reads
 * the Tedix consent ledger and memberships, so a Tedix revoke, switch-off or
 * membership removal takes effect on the next request. A change made only at
 * the provider (consent deleted there, user removed from a tenant there) takes
 * effect within the TTL. Failed or incomplete provider reads are never kept.
 * A platform-administration request reuses these facts but reads the user's
 * role and tenants again every time, so removing the role ends it at once.
 */
export interface ProviderGrantFacts {
	supportedScopes: ReadonlySet<string>;
	appId: string;
	consentScopes: ReadonlySet<string> | null;
	liveTenants: ReadonlySet<string>;
	platformAdmin: boolean;
}

export const providerFactsCache = new ProviderFactsCache<ProviderGrantFacts>();

/** Drop this isolate's provider facts for one user's client, or for all. */
export function forgetHumanMcpProviderFacts(filter?: {
	descopeUserId: string;
	mcpServerId?: string;
	clientId?: string;
}) {
	providerFactsCache.forget(
		filter &&
			((key) => {
				const [userId, mcpServerId, clientId] = JSON.parse(key) as string[];
				return (
					userId === filter.descopeUserId &&
					(filter.mcpServerId === undefined ||
						mcpServerId === filter.mcpServerId) &&
					(filter.clientId === undefined || clientId === filter.clientId)
				);
			}),
	);
}
