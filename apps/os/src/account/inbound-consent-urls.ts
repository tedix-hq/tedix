export const INBOUND_CONSENT_RECOVERY_STORAGE_PREFIX =
	"tedix-inbound-consent-authorization:";

type ConsentRecoveryStorage = Pick<Storage, "getItem" | "setItem">;

export function inboundConsentTenant(url: string): string | undefined {
	try {
		return new URL(url).searchParams.get("tenant")?.trim() || undefined;
	} catch {
		return undefined;
	}
}

export function trustedInboundConsentAuthorizationUrl(
	url: string,
): string | null {
	try {
		const candidate = new URL(url);
		if (
			candidate.protocol === "https:" &&
			["api.descope.com", "auth.tedix.dev"].includes(candidate.hostname) &&
			/\/authorize\/?$/.test(candidate.pathname)
		) {
			return candidate.href;
		}
	} catch {
		// An absent or non-URL referrer is normal under strict referrer policies.
	}
	return null;
}

/**
 * Stable return URL for any provider redirect started by this flow. Descope
 * reads `code` and `descope-login-flow` directly from `window.location`, then
 * removes them. Passing that one-time callback back as `redirectUrl` stores a
 * spent provider code in the running flow and makes a later redirect replay it.
 */
export function inboundConsentResourceUrl(
	locationUrl: string,
	authorizationUrl?: string | null,
): string | null {
	try {
		const resources = [
			locationUrl,
			...(authorizationUrl ? [authorizationUrl] : []),
		].flatMap((source) => {
			const params = new URL(source).searchParams;
			return [...params.getAll("resource"), ...params.getAll("oidc_resource")];
		});
		if (!resources.length) return null;
		const normalized = resources.map((resource) => {
			if (!resource || resource.length > 2048) return null;
			const url = new URL(resource);
			return url.protocol === "https:" &&
				!url.username &&
				!url.password &&
				!url.search &&
				!url.hash
				? url.toString()
				: null;
		});
		if (
			normalized.some((resource) => resource === null) ||
			new Set(normalized).size !== 1
		)
			return null;
		return normalized[0] ?? null;
	} catch {
		return null;
	}
}

export function inboundConsentCallbackUrl(
	locationUrl: string,
	authorizationUrl?: string | null,
): string {
	const source = new URL(locationUrl);
	const callback = new URL(source.pathname, source.origin);
	const tenant = source.searchParams.get("tenant")?.trim();
	if (tenant) callback.searchParams.set("tenant", tenant);
	const appId = source.searchParams.get("third_party_app_id")?.trim();
	if (appId && /^TPA[A-Za-z0-9_-]{1,252}$/.test(appId)) {
		callback.searchParams.set("third_party_app_id", appId);
	}
	const resource = inboundConsentResourceUrl(locationUrl, authorizationUrl);
	if (resource) callback.searchParams.set("resource", resource);
	return callback.toString();
}

function inboundConsentStateId(locationUrl: string): string | null {
	try {
		const stateId = new URL(locationUrl, "https://os.invalid").searchParams.get(
			"third_party_app_state_id",
		);
		return stateId && stateId.length <= 512 ? stateId : null;
	} catch {
		return null;
	}
}

function inboundConsentRecoveryStorageKey(locationUrl: string): string | null {
	const stateId = inboundConsentStateId(locationUrl);
	return stateId
		? `${INBOUND_CONSENT_RECOVERY_STORAGE_PREFIX}${stateId}`
		: null;
}

/**
 * The provider callback URL carries no state id, so the authorize URL is also
 * kept per application. Retrying replays that request, which issues a fresh
 * state id.
 */
function inboundConsentAppRecoveryStorageKey(
	locationUrl: string,
): string | null {
	try {
		const appId = new URL(locationUrl).searchParams
			.get("third_party_app_id")
			?.trim();
		return appId && /^TPA[A-Za-z0-9_-]{1,252}$/.test(appId)
			? `${INBOUND_CONSENT_RECOVERY_STORAGE_PREFIX}app:${appId}`
			: null;
	} catch {
		return null;
	}
}

/**
 * Preserve the immutable Descope `/authorize` request across the external IdP
 * round trip. Only the opaque transaction URL is stored; provider codes,
 * session tokens, and callback parameters are never persisted.
 */
export function inboundConsentRecoveryUrl(
	locationUrl: string,
	referrerUrl: string,
	storage: ConsentRecoveryStorage,
): string | null {
	const storageKey = inboundConsentRecoveryStorageKey(locationUrl);
	const appStorageKey = inboundConsentAppRecoveryStorageKey(locationUrl);
	const trustedReferrer = trustedInboundConsentAuthorizationUrl(referrerUrl);
	if (trustedReferrer) {
		for (const key of [storageKey, appStorageKey]) {
			if (!key) continue;
			try {
				storage.setItem(key, trustedReferrer);
			} catch {
				// Storage may be denied; the current document can still recover.
			}
		}
		return trustedReferrer;
	}
	const key = storageKey ?? appStorageKey;
	if (!key) return null;
	try {
		return trustedInboundConsentAuthorizationUrl(storage.getItem(key) ?? "");
	} catch {
		return null;
	}
}
