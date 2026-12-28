/**
 * EU provider catalog for the self-host adapters.
 *
 * Every adapter sends a request only to an origin listed here with an enabled,
 * unexpired `eu` entry for its capability. There is no default provider and no
 * fallback: no matching entry means the call fails before any request is made.
 */

export type EuCapability =
	| "chat"
	| "embeddings"
	| "speech"
	| "ocr"
	| "email"
	| "vector"
	| "browser";

export interface EuProviderEntry {
	capability: EuCapability;
	/** Exact HTTPS origin of the regional endpoint, for example the EU Azure OpenAI resource. */
	origin: string;
	jurisdiction: "eu";
	/** Pointer to the processing and retention evidence an operator reviewed. */
	evidenceRef: string;
	/** ISO-8601 time after which the entry no longer counts. */
	expiresAt: string;
	enabled: boolean;
	/** Deployment (Azure), collection (vector) or sender domain (email), when the capability needs one. */
	resource?: string;
	/** Name of the secret on the adapter Worker that holds the API key. */
	credentialRef: string;
}

export type EuResidencyErrorCode =
	| "EU_PROVIDER_POOL_REQUIRED"
	| "EU_PROVIDER_ROUTE_REQUIRED"
	| "EU_PROVIDER_CREDENTIAL_REQUIRED";

export class EuResidencyError extends Error {
	readonly providerRequestSent = false;
	constructor(
		readonly code: EuResidencyErrorCode,
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "EuResidencyError";
	}
}

export function normalizeHttpsOrigin(value: string): string | null {
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password) return null;
		if (url.pathname !== "/" || url.search || url.hash) return null;
		return url.origin;
	} catch {
		return null;
	}
}

/** Parse the operator's catalog JSON. Malformed input is an empty catalog, never a guess. */
export function parseEuCatalog(raw: string | undefined): EuProviderEntry[] {
	if (!raw?.trim()) return [];
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return [];
	}
	return Array.isArray(value) ? (value as EuProviderEntry[]) : [];
}

export interface EuRoute {
	entry: EuProviderEntry;
	origin: string;
	apiKey: string;
}

/**
 * The one entry that may serve a capability. Throws, without any request,
 * when none qualifies or its credential is missing.
 */
export function resolveEuRoute(
	catalog: readonly EuProviderEntry[],
	capability: EuCapability,
	secrets: Readonly<Record<string, string | undefined>>,
	now: number,
	need: { resource?: boolean } = {},
): EuRoute {
	const entries = catalog.filter((entry) => entry?.capability === capability);
	if (!entries.length)
		throw new EuResidencyError(
			"EU_PROVIDER_POOL_REQUIRED",
			`This installation requires EU processing and has no EU ${capability} provider configured. An operator must add one with its regional endpoint and processing evidence. No request was sent.`,
		);
	const entry = entries.find(
		(candidate) =>
			candidate.enabled === true &&
			candidate.jurisdiction === "eu" &&
			Date.parse(candidate.expiresAt) > now &&
			normalizeHttpsOrigin(candidate.origin) !== null &&
			typeof candidate.evidenceRef === "string" &&
			candidate.evidenceRef.trim() !== "" &&
			(!need.resource || !!candidate.resource?.trim()),
	);
	if (!entry)
		throw new EuResidencyError(
			"EU_PROVIDER_ROUTE_REQUIRED",
			`No enabled, unexpired EU ${capability} provider with an HTTPS origin and evidence reference is configured. Non-EU and unverified routes are never used. No request was sent.`,
		);
	const apiKey = secrets[entry.credentialRef]?.trim();
	if (!apiKey || /[\r\n]/.test(apiKey))
		throw new EuResidencyError(
			"EU_PROVIDER_CREDENTIAL_REQUIRED",
			`An operator must set the secret ${entry.credentialRef} for the EU ${capability} provider at ${entry.origin}. No request was sent.`,
		);
	return { entry, origin: normalizeHttpsOrigin(entry.origin)!, apiKey };
}

export interface AdapterContext {
	catalog: readonly EuProviderEntry[];
	secrets: Readonly<Record<string, string | undefined>>;
	fetch?: typeof fetch;
	now?: () => number;
}

/** Fetch that never follows a redirect off the approved origin. */
export async function euFetch(
	context: AdapterContext,
	route: EuRoute,
	path: string,
	init: RequestInit,
): Promise<Response> {
	const url = new URL(path, route.origin);
	if (url.origin !== route.origin)
		throw new EuResidencyError(
			"EU_PROVIDER_ROUTE_REQUIRED",
			"The request target is outside the approved EU origin. No request was sent.",
		);
	// Workers rejects `redirect: "error"` before sending; "manual" returns a
	// redirect as a non-ok response, which every adapter refuses.
	return (context.fetch ?? fetch)(url, { ...init, redirect: "manual" });
}
