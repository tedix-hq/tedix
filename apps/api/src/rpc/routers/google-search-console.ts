import { createError, ErrorCodes } from "../orpc";
import { googleFetch } from "./google-search-console-auth";

export {
	getGscAccessToken,
	GOOGLE_REQUEST_TIMEOUT_MS,
	googleFetch,
} from "./google-search-console-auth";

export const GSC_BASE = "https://searchconsole.googleapis.com";
export const WMT_BASE = "https://www.googleapis.com/webmasters/v3";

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
