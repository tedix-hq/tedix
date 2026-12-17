import {
	callRpc,
	RpcCallError,
	serviceBindingFetch,
} from "@tedix/api-client/internal";
import { externalAgentScopeCeiling } from "@tedix/api-contract/schemas/external-agent-identity";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";
import { extractJwtScopes, type JWTPayload } from "@tedix/auth/types";
import { federatedWorkloadCredentialId } from "@tedix/auth/workload-identity";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { createMcpLogger } from "./log";
import { getPayloadString } from "./m2m-token-audience";

const aihLog = createMcpLogger("mcp.auth.aih");

export interface AihM2mClientScopeContext {
	clientId?: string;
	clientRecordId: string;
	name?: string | null;
	/**
	 * Effective scopes for this client. For a tedi client resolved with a live
	 * profile resolver, these are already bounded to the tedi's CURRENT D1
	 * capability profile — see {@link intersectScopes} and the request-time
	 * intersection in {@link resolveAihM2mClientScopeContext}.
	 */
	scopes: string[];
	tags: string[];
	/**
	 * The tedi id parsed from the client's `tedi:{id}` tag, when this is a tedi
	 * client (not an external-agent or CI client). Present regardless of whether
	 * a live-profile resolver was supplied.
	 */
	tediId?: string;
	/**
	 * The freshly-resolved (uncached) live D1 capability-profile scopes for
	 * {@link AihM2mClientScopeContext.tediId}, when a resolver was supplied and
	 * succeeded. The MCP edge enforces the intersection of these scopes and
	 * the exact server client's registered grant.
	 */
	tediProfileScopes?: string[];
	externalAgent?: {
		organizationId: string;
		principalId: string;
		sessionId: string;
	};
}

/**
 * Intersect a registered AIH client's baked scopes with the tedi's live D1
 * capability-profile scopes. The result is the subset present in BOTH: a
 * stale-broad client credential can never exceed the tedi's current profile,
 * and the profile can never silently widen a client past what it was
 * registered for. Order-preserving on the client scopes and de-duplicated.
 *
 * This is a pure, additive tightening: when the client scopes already equal the
 * profile scopes (the normal freshly-synced case) it is a no-op.
 */
export function intersectScopes(
	clientScopes: readonly string[],
	profileScopes: readonly string[],
): string[] {
	const profileSet = new Set(profileScopes);
	return [...new Set(clientScopes)].filter(
		(scope) =>
			profileSet.has(scope) ||
			(scope === "connections.read" && hasScope([...profileScopes], scope)),
	);
}

export interface ResolvedExternalAgentSessionAuth {
	credentialScopes?: string[] | null;
	tenantPolicyFenced?: boolean;
	/** The organization's own gateway; returned only when Connect asks. */
	connectGateway?: { slug: string; descopeTenantId: string } | null;
	principal: {
		id: string;
		organizationId: string;
		key: string;
		displayName: string;
		status: "active";
		metadata?: Record<string, unknown>;
	};
	session: {
		id: string;
		organizationId: string;
		principalId: string;
		harness: string;
		harnessVersion: string;
		modelProvider: string;
		modelId: string;
		modelVersion: string;
		identitySource: "native" | "explicit" | "derived";
		status: "active";
		creditEligible: boolean;
	};
}

const AIH_M2M_CLIENT_SCOPE_CACHE_MAX_ENTRIES = 100;
const AIH_M2M_CLIENT_SCOPE_CACHE_TTL_MS = 10_000;
/**
 * Short TTL for genuine misses (search succeeded, no matching client): a
 * freshly CLI-minted M2M client may not be visible to Descope search yet
 * (create→search propagation race), so a long-lived null would reject the
 * credential with tenant_mismatch "JWT has no tenant context" for minutes.
 * Transient search errors are never cached at all
 * (see lib/tenant-match.ts OrgTenantLookup for the same resolved/unresolved
 * pattern).
 */
const AIH_M2M_CLIENT_SCOPE_MISS_TTL_MS = 2_000;
const aihM2mClientScopeCache = new Map<
	string,
	{ value: Promise<AihM2mClientScopeContext | null>; expiresAt: number }
>();

interface AihMcpClientRecord {
	id?: string;
	name?: string | null;
	clientId?: string | null;
	client_id?: string | null;
	scopes?: string[] | null;
	tags?: string[] | null;
}

/**
 * AIH M2M tokens for tedis are issued under the platform Descope tenant, so
 * their JWT tenant is identity-provider metadata rather than the customer's
 * Tedix organization. Bind the request to the tedi's live D1 organization,
 * falling back only to the served app's already-resolved organization.
 */
export function resolveAihM2mTediOrganizationId(input: {
	liveOrganizationId?: string | null;
	servedAppOrganizationId?: string | null;
}): string | null {
	return input.liveOrganizationId ?? input.servedAppOrganizationId ?? null;
}

function getMcpClientId(client: AihMcpClientRecord): string | null {
	return client.clientId ?? client.client_id ?? null;
}

function shouldAttemptAihM2mScopeHydration(
	payload: Record<string, unknown>,
): boolean {
	// Descope's SDK-normalized payload currently rewrites AIH M2M `iss` to the
	// project id, so the raw `/v1/apps/agentic/.../{mcpServerId}` issuer is not a
	// reliable post-validation signal. The authoritative check is the registered
	// AIH client lookup below, keyed by the validated token's client id.
	// A human consent token (consent id plus Tedix consent revision) is never an
	// AIH client credential, and the lookup would only cost a Descope round trip
	// per request. Skipping it fails closed: such a token must pass the human
	// grant check instead.
	if (
		getPayloadString(payload, "dci") &&
		getPayloadString(payload, "tedixConsentRevision")
	)
		return false;
	const hasClientId =
		Boolean(getPayloadString(payload, "client_id")) ||
		Boolean(getPayloadString(payload, "azp"));
	return hasClientId && Boolean(getPayloadString(payload, "sub"));
}

function normalizeAihM2mClientScopeContext(
	client: AihMcpClientRecord,
): AihM2mClientScopeContext | null {
	if (!client.id) return null;
	const tags = [...new Set(client.tags ?? [])].filter(Boolean);
	const isTediClient = tags.some((tag) => tag.startsWith("tedi:"));
	const isCiReleaseSmokeClient = tags.includes("ci:release-smoke");
	const isExternalAgentClient = tags.includes("external-agent");
	const taggedUuid = (prefix: string): string | null => {
		const matches = tags
			.filter((tag) => tag.startsWith(prefix))
			.map((tag) => tag.slice(prefix.length));
		if (matches.length !== 1) return null;
		return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
			matches[0]!,
		)
			? matches[0]!
			: null;
	};
	let externalAgent: AihM2mClientScopeContext["externalAgent"];
	if (isExternalAgentClient) {
		const organizationId = taggedUuid("external-agent-org:");
		const principalId = taggedUuid("external-agent-principal:");
		const sessionId = taggedUuid("external-agent-session:");
		if (!organizationId || !principalId || !sessionId || isTediClient)
			return null;
		externalAgent = { organizationId, principalId, sessionId };
	}
	if (!isTediClient && !isCiReleaseSmokeClient && !externalAgent) return null;
	const tediTag = tags.find((tag) => tag.startsWith("tedi:"));
	const tediId =
		isTediClient && tediTag ? tediTag.slice("tedi:".length) : undefined;
	return {
		clientRecordId: client.id,
		clientId: getMcpClientId(client) ?? undefined,
		name: client.name,
		scopes: [...new Set(client.scopes ?? [])].filter(Boolean),
		tags,
		tediId: tediId || undefined,
		externalAgent,
	};
}

const RESOLVE_SESSION_AUTH_RPC = "externalAgentIdentity/resolveSessionAuth";

class ExternalAgentSessionMismatchError extends Error {}

export async function resolveExternalAgentSessionAuth(
	env: CloudflareEnv,
	identity: NonNullable<AihM2mClientScopeContext["externalAgent"]>,
	clientRecordId: string,
	registeredScopes?: string[],
	fresh = false,
	connectGateway = false,
	includeTenantPolicyPresence = false,
): Promise<ResolvedExternalAgentSessionAuth & { scopes: string[] }> {
	const resolved = await callRpc<ResolvedExternalAgentSessionAuth | null>(
		RESOLVE_SESSION_AUTH_RPC,
		{
			...identity,
			clientRecordId,
			...(fresh ? { fresh: true } : {}),
			...(connectGateway ? { connectGateway: true } : {}),
			...(includeTenantPolicyPresence
				? { includeTenantPolicyPresence: true }
				: {}),
		},
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": identity.organizationId,
			},
		},
	);
	if (
		!resolved ||
		resolved.principal.id !== identity.principalId ||
		resolved.session.id !== identity.sessionId ||
		resolved.principal.organizationId !== identity.organizationId
	) {
		throw new ExternalAgentSessionMismatchError(
			"External-agent session validation returned mismatched identity",
		);
	}
	const ceiling = externalAgentScopeCeiling(resolved.principal.metadata);
	const envelope = clientRecordId.startsWith("session:")
		? (resolved.credentialScopes ?? [])
		: (registeredScopes ?? []);
	const scopes = registeredScopes
		? envelope.filter((scope) => registeredScopes.includes(scope))
		: envelope;
	return {
		...resolved,
		scopes:
			ceiling === undefined
				? scopes
				: scopes.filter((scope) => ceiling.includes(scope)),
	};
}

async function searchAihMcpServerClientsViaApi(
	env: CloudflareEnv,
	mcpServerId: string,
	clientId: string,
): Promise<AihMcpClientRecord[]> {
	const result = await callRpc<{ clients?: AihMcpClientRecord[] }>(
		"descopeAih/searchMcpClients",
		{ mcpServerId, clientId },
		{
			apiUrl: "https://api",
			fetch: serviceBindingFetch(env.API_SERVICE),
			headers: {
				"X-Service-Binding": "true",
				"X-Tedix-Org-Id": "system",
				// The API intentionally keeps AIH client inventory behind the
				// platform-admin machine boundary. This trusted service binding is
				// the MCP edge's narrow delegation for that exact lookup.
				"X-Tedix-Tedi-Scopes": "platform:admin",
			},
		},
	);
	return result.clients ?? [];
}

/**
 * Recheck authority against the provider. Return null for a mismatch and reject
 * if a lookup fails. `fresh: false` lets the API answer from its short-lived
 * registration memory (as the request's own session check does), for a lookup
 * that is revalidated afresh before the tool runs.
 */
export async function resolveFreshExternalAgentAihAuthority(
	env: CloudflareEnv,
	identity: {
		organizationId: string;
		principalId: string;
		sessionId: string;
		clientRecordId: string;
		clientId: string;
		mcpServerId: string;
	},
	options: { fresh?: boolean } = {},
): Promise<{ scopes: string[] } | null> {
	if (
		![
			identity.organizationId,
			identity.principalId,
			identity.sessionId,
			identity.clientRecordId,
			identity.clientId,
			identity.mcpServerId,
		].every((value) => typeof value === "string" && value.length > 0)
	)
		return null;
	try {
		if (identity.clientRecordId.startsWith("session:")) {
			if (identity.clientId !== `external-agent:${identity.principalId}`)
				return null;
			const session = await resolveExternalAgentSessionAuth(
				env,
				identity,
				identity.clientRecordId,
				undefined,
				options.fresh !== false,
			);
			return { scopes: session.scopes };
		}
		const clients = await searchAihMcpServerClientsViaApi(
			env,
			identity.mcpServerId,
			identity.clientId,
		);
		const exact = clients.filter(
			(client) =>
				client.id === identity.clientRecordId &&
				getMcpClientId(client) === identity.clientId,
		);
		if (exact.length !== 1) return null;
		const client = normalizeAihM2mClientScopeContext(exact[0]!);
		if (
			!client?.externalAgent ||
			client.externalAgent.organizationId !== identity.organizationId ||
			client.externalAgent.principalId !== identity.principalId ||
			client.externalAgent.sessionId !== identity.sessionId
		)
			return null;
		const session = await resolveExternalAgentSessionAuth(
			env,
			client.externalAgent,
			identity.clientRecordId,
			client.scopes,
		);
		return { scopes: session.scopes };
	} catch (error) {
		if (
			error instanceof ExternalAgentSessionMismatchError ||
			(error instanceof RpcCallError &&
				error.path === RESOLVE_SESSION_AUTH_RPC &&
				error.status === 404)
		)
			return null;
		throw error;
	}
}

/**
 * Invalidate in-process AIH M2M client scope cache entries.
 * Returns the count of deleted entries.
 *
 * NOTE: This invalidates the in-process cache only. The service-binding call
 * from apps/api reaches one MCP isolate; the 10-second TTL covers remaining isolates.
 */
export function invalidateAihM2mClientScopeCache(filter?: {
	mcpServerId?: string;
}): number {
	if (!filter?.mcpServerId) {
		const count = aihM2mClientScopeCache.size;
		aihM2mClientScopeCache.clear();
		return count;
	}
	const segment = `:${filter.mcpServerId}:`;
	let count = 0;
	for (const key of aihM2mClientScopeCache.keys()) {
		if (key.includes(segment)) {
			aihM2mClientScopeCache.delete(key);
			count++;
		}
	}
	return count;
}

export interface ResolveAihM2mClientScopeOptions {
	/** The exact bearer already authenticated by validateAuth. Never cached. */
	bearerToken?: string;
	/**
	 * Resolve a tedi's current live D1 capability-profile scopes at request time.
	 * When supplied and the matched client is a tedi client, the returned
	 * context's `scopes` are intersected with these so a stale-broad registered
	 * client credential can never exceed the tedi's live profile (defense in
	 * depth against a capability downgrade that has not yet propagated to the
	 * Descope client registration). A tedi whose live profile did not resolve
	 * must yield `[]`: registration scopes never stand in for missing D1
	 * authority, and the caller answers that request with a failure response.
	 */
	resolveTediProfileScopes?: (tediId: string) => Promise<readonly string[]>;
}

/**
 * AIH client-credentials tokens do not currently carry the registered MCP
 * client scopes as JWT claims. For tedi M2M callers, hydrate scopes from the
 * verified Descope AIH MCP client registration and let normal edge scope
 * enforcement continue from there.
 *
 * The client lookup itself is cached (see the TTLs above). The optional live
 * tedi-profile intersection is applied after the cache read, at request time,
 * so a capability change is reflected immediately and no profile snapshot is
 * ever stored in the shared client cache.
 */
export async function resolveAihM2mClientScopeContext(
	env: CloudflareEnv,
	payload: Record<string, unknown>,
	mcpServerId: string,
	options?: ResolveAihM2mClientScopeOptions,
): Promise<AihM2mClientScopeContext | null> {
	if (!env.DESCOPE_PROJECT_ID || !mcpServerId) {
		return null;
	}

	if (payload.iss === "tedix:token-exchange") {
		if (!options?.bearerToken) throw new Error("Missing session bearer");
		const claims = await verifyExchangedToken(options.bearerToken, {
			secret: env.PLATFORM_SERVICE_TOKEN,
			audience: String(payload.aud),
		});
		const sessionId = claims.sub.replace(/^external-agent-session:/, "");
		const principalId = claims.act.sub.replace(/^external-agent:/, "");
		if (
			!claims.sub.startsWith("external-agent-session:") ||
			!claims.act.sub.startsWith("external-agent:") ||
			claims.act.act
		) {
			throw new Error("Invalid external-agent exchange subject");
		}
		return {
			clientId: claims.act.sub,
			clientRecordId: `session:${claims.jti}`,
			tags: [],
			scopes: claims.scopes,
			externalAgent: {
				organizationId: claims.organizationId,
				principalId,
				sessionId,
			},
		};
	}

	if (payload.tedixWorkloadFederation === true) {
		const clientId =
			getPayloadString(payload, "azp") ??
			getPayloadString(payload, "client_id");
		if (!options?.bearerToken || !clientId)
			throw new Error("Missing federated bearer binding");
		const clientRecordId = await federatedWorkloadCredentialId(
			options.bearerToken,
		);
		const resolved = await callRpc<{
			principal: { id: string; organizationId: string };
			session: { id: string };
			allowedScopes: string[];
		}>(
			"externalAgentIdentity/resolveFederatedSessionAuth",
			{ clientRecordId, mcpServerId, clientId },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: { "X-Service-Binding": "true" },
			},
		);
		return {
			clientId,
			clientRecordId,
			tags: [],
			scopes: extractJwtScopes(payload as JWTPayload).filter((scope) =>
				resolved.allowedScopes.includes(scope),
			),
			externalAgent: {
				organizationId: resolved.principal.organizationId,
				principalId: resolved.principal.id,
				sessionId: resolved.session.id,
			},
		};
	}

	if (!shouldAttemptAihM2mScopeHydration(payload)) {
		return null;
	}

	const subject = getPayloadString(payload, "sub");
	const authorizedParty =
		getPayloadString(payload, "azp") ?? getPayloadString(payload, "client_id");
	if (!subject && !authorizedParty) return null;

	const cacheKey = [
		env.DESCOPE_PROJECT_ID,
		mcpServerId,
		subject ?? "",
		authorizedParty ?? "",
	].join(":");
	const cached = aihM2mClientScopeCache.get(cacheKey);
	const now = Date.now();
	if (cached && cached.expiresAt > now) {
		return boundTediClientScopesToLiveProfile(await cached.value, options);
	}

	// Cache the pending lookup before yielding, retaining raw registration scopes.
	const entry: {
		value: Promise<AihM2mClientScopeContext | null>;
		expiresAt: number;
	} = {
		expiresAt: now + AIH_M2M_CLIENT_SCOPE_CACHE_TTL_MS,
		value: Promise.resolve().then(async () => {
			let value: AihM2mClientScopeContext | null = null;
			try {
				// Descope's unfiltered search is windowed. Once a busy MCP resource has
				// enough registrations, a freshly issued external-agent client can fall
				// outside that window and be misclassified as ordinary OAuth. Filter by
				// the validated token's exact client id so catalog size cannot affect
				// authentication. `azp` is canonical for AIH client credentials;
				// `client_id` is the SDK-normalized equivalent used by some issuers.
				const clientId = authorizedParty ?? subject!;
				const clients = await searchAihMcpServerClientsViaApi(
					env,
					mcpServerId,
					clientId,
				);
				const client = clients.find((candidate) => {
					const clientId = getMcpClientId(candidate);
					return (
						!!subject &&
						candidate.id === subject &&
						!!authorizedParty &&
						clientId === authorizedParty
					);
				});
				value = client ? normalizeAihM2mClientScopeContext(client) : null;
			} catch (error) {
				aihLog.warn("Failed to hydrate M2M client scopes", {
					event: "aih.m2m_scope_hydration_failed",
					mcpServerId,
					outcome: "unavailable",
					error,
				});
				// A failed lookup is not a human credential. Propagate without caching so
				// the edge refuses before dispatch instead of validating a human grant.
				if (aihM2mClientScopeCache.get(cacheKey) === entry)
					aihM2mClientScopeCache.delete(cacheKey);
				throw error;
			}

			if (!value) entry.expiresAt = now + AIH_M2M_CLIENT_SCOPE_MISS_TTL_MS;
			return value;
		}),
	};
	aihM2mClientScopeCache.set(cacheKey, entry);
	if (aihM2mClientScopeCache.size > AIH_M2M_CLIENT_SCOPE_CACHE_MAX_ENTRIES) {
		for (const [key, entry] of aihM2mClientScopeCache) {
			if (entry.expiresAt <= now) aihM2mClientScopeCache.delete(key);
		}
		// TTL alone cannot bound a burst of fresh caller keys. Evict oldest
		// insertions after expired entries; authority is re-read on the next miss.
		while (
			aihM2mClientScopeCache.size > AIH_M2M_CLIENT_SCOPE_CACHE_MAX_ENTRIES
		) {
			const oldestKey = aihM2mClientScopeCache.keys().next().value;
			if (oldestKey === undefined) break;
			aihM2mClientScopeCache.delete(oldestKey);
		}
	}

	return boundTediClientScopesToLiveProfile(await entry.value, options);
}

/**
 * Request-time defense in depth for the tedi M2M path: bound a tedi client's
 * baked (registration-time) scopes to its current live D1 capability profile.
 * Non-tedi clients (external agents, CI release-smoke) are returned unchanged —
 * they have no D1 capability profile and their registration is the authority.
 * Returns a shallow copy so the shared cache is never mutated.
 */
async function boundTediClientScopesToLiveProfile(
	value: AihM2mClientScopeContext | null,
	options?: ResolveAihM2mClientScopeOptions,
): Promise<AihM2mClientScopeContext | null> {
	if (!value || !value.tediId || !options?.resolveTediProfileScopes) {
		return value;
	}
	const profileScopes = await options.resolveTediProfileScopes(value.tediId);
	return {
		...value,
		scopes: intersectScopes(value.scopes, profileScopes),
		tediProfileScopes: [...profileScopes],
	};
}
