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
