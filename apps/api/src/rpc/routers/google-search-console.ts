import { ConnectionTokenLookupError } from "@tedix/auth/connection-token-errors";
import { fetchTenantConnectionToken } from "@tedix/auth/connections";
import { DESCOPE_DEFAULT_BASE_URL } from "@tedix/auth/types";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getDescopeManagement } from "../../lib/descope-management";
import {
	type BaseContext,
	createError,
	createUnavailableError,
	ErrorCodes,
} from "../orpc";

export const GSC_BASE = "https://searchconsole.googleapis.com";
export const WMT_BASE = "https://www.googleapis.com/webmasters/v3";

interface GscEnv extends CloudflareEnv {
	GSC_PROVIDER_ID?: string;
}

export const GOOGLE_REQUEST_TIMEOUT_MS = 15_000;

export async function googleFetch(
	url: string,
	init: RequestInit,
	label: string,
): Promise<Response> {
	try {
		return await fetch(url, {
			...init,
			signal: AbortSignal.timeout(GOOGLE_REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		if (
			error instanceof Error &&
			(error.name === "TimeoutError" || error.name === "AbortError")
		) {
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				`${label} timed out after ${GOOGLE_REQUEST_TIMEOUT_MS}ms`,
			);
		}
		throw error;
	}
}

const GOOGLE_SA_SCOPES =
	"https://www.googleapis.com/auth/webmasters https://www.googleapis.com/auth/siteverification";

function base64url(data: ArrayBuffer | Uint8Array | string): string {
	const bytes =
		typeof data === "string"
			? new TextEncoder().encode(data)
			: data instanceof Uint8Array
				? data
				: new Uint8Array(data);
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=/g, "");
}

interface CachedToken {
	token: string;
	expiresAt: number;
}
let saTokenCache: CachedToken | null = null;

async function getGoogleAccessTokenViaServiceAccount(
	serviceAccountKeyJson: string,
): Promise<string> {
	const now = Math.floor(Date.now() / 1000);
	if (saTokenCache && saTokenCache.expiresAt - 60 > now) {
		return saTokenCache.token;
	}

	const sa = JSON.parse(serviceAccountKeyJson) as {
		client_email: string;
		private_key: string;
	};

	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = base64url(
		JSON.stringify({
			iss: sa.client_email,
			scope: GOOGLE_SA_SCOPES,
			aud: "https://oauth2.googleapis.com/token",
			iat: now,
			exp: now + 3600,
		}),
	);

	const pemContents = sa.private_key.replace(
		/-----(?:BEGIN|END) PRIVATE KEY-----|\n/g,
		"",
	);
	const keyBuffer = Uint8Array.from(atob(pemContents), (c) => c.charCodeAt(0));

	const key = await crypto.subtle.importKey(
		"pkcs8",
		keyBuffer,
		{ name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
		false,
		["sign"],
	);

	const unsigned = `${header}.${payload}`;
	const signature = await crypto.subtle.sign(
		"RSASSA-PKCS1-v1_5",
		key,
		new TextEncoder().encode(unsigned),
	);
	const jwt = `${unsigned}.${base64url(signature)}`;

	const resp = await googleFetch(
		"https://oauth2.googleapis.com/token",
		{
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${jwt}`,
		},
		"Google service-account token request",
	);
	const body = (await resp.json()) as {
		access_token?: string;
		expires_in?: number;
		error?: string;
	};
	if (!body.access_token) {
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			`Google service-account auth failed: ${body.error || JSON.stringify(body)}`,
		);
	}
	saTokenCache = {
		token: body.access_token,
		expiresAt: now + (body.expires_in ?? 3600),
	};
	return body.access_token;
}

export async function getGscAccessToken(
	context: BaseContext,
	organizationId: string,
): Promise<string> {
	const env = context.env as GscEnv;

	// Prefer service account: org-agnostic, no expiring user tokens, no reconnect dance.
	if (env.GOOGLE_SERVICE_ACCOUNT_KEY) {
		return getGoogleAccessTokenViaServiceAccount(
			env.GOOGLE_SERVICE_ACCOUNT_KEY,
		);
	}

	const providerId = env.GSC_PROVIDER_ID || "google";
	const org = await getOrganizationById(context.db, organizationId);
	if (!org?.descopeTenantId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Organization has no Descope tenant; cannot fetch Google connection token.",
		);
	}
	const client = getDescopeManagement(
		{
			...context.env,
			DESCOPE_BASE_URL:
				context.env.DESCOPE_BASE_URL || DESCOPE_DEFAULT_BASE_URL,
		},
		true,
	);
	let token: Awaited<ReturnType<typeof fetchTenantConnectionToken>>;
	try {
		token = await fetchTenantConnectionToken(
			client,
			providerId,
			org.descopeTenantId,
		);
	} catch (error) {
		if (!(error instanceof ConnectionTokenLookupError)) throw error;
		throw createUnavailableError(
			"token_vault_lookup_failed",
			"The Google connection could not be checked right now. Try again later.",
			error.lookupKind,
		);
	}
	if (token?.reconnectNeeded) {
		throw createError(
			ErrorCodes.CONFLICT,
			`Reconnect Google for provider "${providerId}" in Admin > Connections (/admin/connections).`,
		);
	}
	if (!token?.accessToken) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`No Google connection found for provider "${providerId}". Connect in Admin > Connections (/admin/connections), or set GOOGLE_SERVICE_ACCOUNT_KEY.`,
		);
	}
	return token.accessToken;
}

interface GscFetchOpts {
	method?: "GET" | "POST" | "PUT" | "DELETE";
	body?: unknown;
	expectJson?: boolean;
}

// =============================================================================
// SITE VERIFICATION HELPERS — Google's siteVerification API (separate from GSC)
//
// Used to programmatically register the service account as Owner of a property.
// =============================================================================

export const SV_BASE = "https://www.googleapis.com/siteVerification/v1";

interface VerificationTokenResponse {
	token?: string;
	method?: string;
	error?: { message?: string; code?: number };
}

interface VerificationClaimResponse {
	id?: string;
	site?: { type: string; identifier: string };
	owners?: string[];
	error?: { message?: string; code?: number };
}

export type GoogleVerificationMethod = "META" | "DNS_TXT";
export type GoogleVerificationSiteType = "SITE" | "INET_DOMAIN";

interface VerificationSite {
	type: GoogleVerificationSiteType;
	identifier: string;
	gscSiteUrl: string;
}

export function inferVerificationMethod(
	siteUrl: string,
	override?: GoogleVerificationMethod,
): GoogleVerificationMethod {
	if (override) return override;
	return siteUrl.startsWith("sc-domain:") ? "DNS_TXT" : "META";
}

export function resolveVerificationSite(
	siteUrl: string,
	method: GoogleVerificationMethod,
	override?: GoogleVerificationSiteType,
): VerificationSite {
	const type =
		override ??
		(method === "DNS_TXT" || siteUrl.startsWith("sc-domain:")
			? "INET_DOMAIN"
			: "SITE");

	if (type === "SITE") {
		return { type, identifier: siteUrl, gscSiteUrl: siteUrl };
	}

	const identifier = siteUrl
		.replace(/^sc-domain:/, "")
		.replace(/^https?:\/\//, "")
		.replace(/\/.*$/, "")
		.replace(/\.$/, "");
	return { type, identifier, gscSiteUrl: `sc-domain:${identifier}` };
}

/**
 * Request a verification token from Google. META returns just the bare token
 * string (Google sometimes wraps it as a full `<meta>` tag). DNS_TXT returns
 * the full TXT content to publish at the zone apex.
 */
export async function requestSiteVerificationToken(
	site: VerificationSite,
	method: GoogleVerificationMethod,
	accessToken: string,
): Promise<string> {
	const resp = await googleFetch(
		`${SV_BASE}/token`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				verificationMethod: method,
				site: { type: site.type, identifier: site.identifier },
			}),
		},
		"siteVerification token request",
	);
	const body = (await resp
		.json()
		.catch(() => null)) as VerificationTokenResponse | null;
	if (!resp.ok || typeof body?.token !== "string" || !body.token) {
		throw createError(
			resp.status === 401 || resp.status === 403
				? ErrorCodes.FORBIDDEN
				: ErrorCodes.BAD_GATEWAY,
			`siteVerification token request failed: ${body?.error?.message ?? `HTTP ${resp.status}`}`,
		);
	}
	if (method === "META") {
		const match = body.token.match(/content="([^"]+)"/);
		return match?.[1] ?? body.token;
	}
	return body.token;
}

/**
 * Claim verification of a property. For META, the verification meta tag must
 * already be live on the public site. For DNS_TXT, the TXT record must be live
 * for the domain identifier.
 */
export async function claimSiteVerification(
	site: VerificationSite,
	method: GoogleVerificationMethod,
	accessToken: string,
): Promise<{ ok: boolean; owners?: string[]; error?: string }> {
	const resp = await googleFetch(
		`${SV_BASE}/webResource?verificationMethod=${method}`,
		{
			method: "POST",
			headers: {
				Authorization: `Bearer ${accessToken}`,
				"Content-Type": "application/json",
			},
			body: JSON.stringify({
				site: { type: site.type, identifier: site.identifier },
			}),
		},
		"siteVerification claim request",
	);
	const body = (await resp
		.json()
		.catch(() => ({}))) as VerificationClaimResponse;
	if (resp.ok) {
		return { ok: true, owners: body.owners };
	}
	return {
		ok: false,
		error: body.error?.message ?? `HTTP ${resp.status}`,
	};
}

export async function releaseSiteVerification(
	siteUrl: string,
	site: VerificationSite,
	accessToken: string,
) {
	const headers = { Authorization: `Bearer ${accessToken}` };
	try {
		const listResponse = await googleFetch(
			`${SV_BASE}/webResource`,
			{ headers },
			"siteVerification resource listing",
		);
		if (listResponse.ok) {
			const resources = (await listResponse.json()) as {
				items?: Array<{ id?: string; site?: { identifier?: string } }>;
			};
			const match = resources.items?.find(
				(resource) =>
					resource.site?.identifier === siteUrl ||
					resource.site?.identifier === site.identifier,
			);
			if (match?.id) {
				const response = await googleFetch(
					`${SV_BASE}/webResource/${encodeURIComponent(match.id)}`,
					{ method: "DELETE", headers },
					"siteVerification resource deletion",
				);
				return {
					verificationReleased: response.ok,
					verificationStatus: response.status,
				};
			}
		}
	} catch {
		// Releasing verification is best-effort after property removal.
	}
	return { verificationReleased: false, verificationStatus: null };
}

export async function gscFetch(
	url: string,
	accessToken: string,
	opts: GscFetchOpts = {},
): Promise<unknown> {
	const method = opts.method ?? "GET";
	const headers: Record<string, string> = {
		Authorization: `Bearer ${accessToken}`,
		Accept: "application/json",
	};
	let body: BodyInit | undefined;
	if (opts.body !== undefined) {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(opts.body);
	}
	const response = await googleFetch(
		url,
		{ method, headers, body },
		`GSC API ${method} request`,
	);
	if (!response.ok) {
		const text = await response.text().catch(() => "");
		throw createError(
			response.status === 401 || response.status === 403
				? ErrorCodes.FORBIDDEN
				: ErrorCodes.BAD_GATEWAY,
			`GSC API ${method} ${url} failed: ${response.status} ${text.slice(0, 500)}`,
		);
	}
	if (opts.expectJson === false || response.status === 204) {
		return null;
	}
	try {
		return await response.json();
	} catch {
		throw createError(
			ErrorCodes.BAD_GATEWAY,
			`GSC API ${method} ${url} returned an invalid JSON response`,
		);
	}
}
