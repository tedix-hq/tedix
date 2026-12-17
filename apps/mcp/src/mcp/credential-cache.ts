import { exchangeClientCredentials } from "@tedix/mcp-shared/auth/client-credentials";

const CREDENTIAL_CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const CREDENTIAL_CACHE_MAX_SIZE = 500; // bound memory usage

interface CachedCredential {
	credentialFingerprint: string;
	accessToken: string;
	expiresAt: number;
}

/** Only exchanged client-credentials bearers are cached, never vault credentials. */
const credentialTokenCache = new Map<string, CachedCredential>();

function getCachedCredential(key: string, fingerprint: string): string | null {
	const entry = credentialTokenCache.get(key);
	if (!entry) return null;
	if (
		entry.expiresAt <= Date.now() ||
		entry.credentialFingerprint !== fingerprint
	) {
		credentialTokenCache.delete(key);
		return null;
	}
	return entry.accessToken;
}

function setCachedCredential(
	key: string,
	accessToken: string,
	credentialFingerprint: string,
	ttlMs?: number,
): void {
	// Overwriting a key must not evict an unrelated entry.
	credentialTokenCache.delete(key);
	if (credentialTokenCache.size >= CREDENTIAL_CACHE_MAX_SIZE) {
		const oldest = credentialTokenCache.keys().next().value;
		if (oldest) credentialTokenCache.delete(oldest);
	}
	credentialTokenCache.set(key, {
		credentialFingerprint,
		accessToken,
		expiresAt: Date.now() + (ttlMs ?? CREDENTIAL_CACHE_TTL_MS),
	});
}

// =============================================================================
// OAUTH2 client credentials exchange
// Exchanges a stored client_id:client_secret (base64) for a bearer token
// via the provider's token endpoint. Cached with server-reported TTL.
// =============================================================================

const CLIENT_CREDENTIALS_SAFETY_MARGIN_MS = 60_000; // expire 60s early

/** Cache key for exchanged client-credentials bearer tokens. */
export function getClientCredentialsCacheKey(
	tediOrOrgId: string,
	connectionId: string,
	tokenUrl: string,
	label?: string,
): string {
	return `cc::${tediOrOrgId}::${connectionId}::${tokenUrl}::${label ?? ""}`;
}

/** Exported for tests — production callers go through executeExternal/executeMcp. */
export async function resolveClientCredentialsToken(
	rawCredential: string,
	tokenUrl: string,
	grantType: string,
	cacheKey: string,
	isDev: boolean,
): Promise<{ token: string | null; error?: string }> {
	// The caller has just read the vault. A replacement must not reuse a bearer
	// minted from the previous secret, even while its provider TTL is valid.
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(
			JSON.stringify([rawCredential, tokenUrl, grantType]),
		),
	);
	const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
	const cached = getCachedCredential(cacheKey, fingerprint);
	if (cached) return { token: cached };

	const result = await exchangeClientCredentials(rawCredential, tokenUrl, {
		grantType,
		ssrf: { allowHttp: isDev },
	});
	if (!result.ok) {
		return { token: null, error: result.error };
	}

	// Expire 60 s before the server-reported lifetime, or at half of a lifetime
	// shorter than two minutes, so a cached bearer never outlives the provider.
	// Fallback to 5 min when the provider reports no lifetime.
	const lifetimeMs = result.token.expiresInSeconds
		? result.token.expiresInSeconds * 1000
		: null;
	const ttlMs =
		lifetimeMs === null
			? CREDENTIAL_CACHE_TTL_MS
			: Math.max(
					lifetimeMs - CLIENT_CREDENTIALS_SAFETY_MARGIN_MS,
					lifetimeMs / 2,
				);
	setCachedCredential(cacheKey, result.token.accessToken, fingerprint, ttlMs);

	return { token: result.token.accessToken };
}
