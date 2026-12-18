import {
	getMcpClientId,
	normalizeAihM2mClientScopeContext,
	searchAihMcpServerClientsViaApi,
	type AihM2mClientScopeContext,
} from "./aih-m2m-client-registration";
import { createMcpLogger } from "./log";

const aihLog = createMcpLogger("mcp.auth.aih");

const AIH_M2M_CLIENT_SCOPE_CACHE_MAX_ENTRIES = 100;
const AIH_M2M_CLIENT_SCOPE_CACHE_TTL_MS = 10_000;
// A newly created client may take time to appear in Descope search. Keep
// genuine misses briefly and never cache transient lookup failures.
const AIH_M2M_CLIENT_SCOPE_MISS_TTL_MS = 2_000;

interface ClientScopeCacheEntry {
	value: Promise<AihM2mClientScopeContext | null>;
	expiresAt: number;
}

const aihM2mClientScopeCache = new Map<string, ClientScopeCacheEntry>();

/**
 * Invalidate entries in this isolate only. The service-binding call reaches
 * one isolate; the 10-second TTL covers the others.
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

export function readAihM2mClientRegistration(
	env: CloudflareEnv,
	mcpServerId: string,
	subject: string | null,
	authorizedParty: string | null,
): Promise<AihM2mClientScopeContext | null> {
	const cacheKey = [
		env.DESCOPE_PROJECT_ID,
		mcpServerId,
		subject ?? "",
		authorizedParty ?? "",
	].join(":");
	const cached = aihM2mClientScopeCache.get(cacheKey);
	const now = Date.now();
	if (cached && cached.expiresAt > now) return cached.value;

	// Cache the pending lookup before yielding, retaining raw registration scopes.
	const entry: ClientScopeCacheEntry = {
		expiresAt: now + AIH_M2M_CLIENT_SCOPE_CACHE_TTL_MS,
		value: Promise.resolve().then(async () => {
			let value: AihM2mClientScopeContext | null;
			try {
				// Descope's unfiltered search is windowed. Query by the exact
				// validated client id so catalog size cannot affect authentication.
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
				// Propagate lookup failures so the edge refuses before dispatch
				// instead of trying to validate a human grant.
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
		// Evict oldest insertions after expired entries to bound fresh keys.
		while (
			aihM2mClientScopeCache.size > AIH_M2M_CLIENT_SCOPE_CACHE_MAX_ENTRIES
		) {
			const oldestKey = aihM2mClientScopeCache.keys().next().value;
			if (oldestKey === undefined) break;
			aihM2mClientScopeCache.delete(oldestKey);
		}
	}

	return entry.value;
}
