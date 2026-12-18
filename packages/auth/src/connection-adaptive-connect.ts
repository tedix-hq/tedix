import { descopeFetch } from "./descope-fetch.ts";
import { DESCOPE_DEFAULT_BASE_URL } from "./types.ts";

/**
 * Adaptive Connect — request an OAuth connection URL for a user.
 *
 * Calls Descope's `POST /v1/mgmt/outbound/app/connect` (Adaptive Connect endpoint).
 * Used when a tool needs an OAuth token that doesn't exist yet, or when additional
 * consent is needed. Returns a URL to redirect the user through the OAuth flow.
 *
 * Auth: `Bearer {PROJECT_ID}:{userToken}` — user JWT (MCP access token), not management key.
 * Scopes default to the connection configuration but callers may pass an
 * explicit scope list to request least-privilege consent for a specific flow.
 *
 * Docs: https://docs.descope.com/agentic-identity-hub/connections/storing-connections#connection-endpoint
 *
 * @param appId - The Descope outbound app ID
 * @param redirectUrl - Where to redirect after the user grants consent
 * @param env - Project ID + optional base URL
 * @param userToken - Raw Descope user JWT (not management key)
 * @param tenantId - Optional tenant ID to associate the token with a specific tenant
 * @param scopes - Optional explicit scopes for this consent request
 * @returns `{ url }` — OAuth authorization URL to redirect the user to
 */
export async function getAdaptiveConnectUrl(
	appId: string,
	redirectUrl: string,
	env: { DESCOPE_PROJECT_ID: string; DESCOPE_BASE_URL?: string },
	userToken: string,
	tenantId?: string,
	scopes?: string[],
	externalIdentifier?: string,
): Promise<{ url: string }> {
	const baseUrl = env.DESCOPE_BASE_URL || DESCOPE_DEFAULT_BASE_URL;

	const body: Record<string, unknown> = {
		appId,
		options: { redirectUrl },
	};
	if (scopes && scopes.length > 0) {
		body.options = { ...(body.options as Record<string, unknown>), scopes };
	}
	if (externalIdentifier !== undefined) {
		if (!externalIdentifier.trim() || externalIdentifier.length > 200) {
			throw new Error("Named connections require a valid account selector");
		}
		body.options = {
			...(body.options as Record<string, unknown>),
			externalIdentifier,
		};
	}
	if (tenantId) {
		body.tenantId = tenantId;
		body.tenantLevel = true;
	}

	const response = await descopeFetch(
		`${baseUrl}/v1/mgmt/outbound/app/connect`,
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${env.DESCOPE_PROJECT_ID}:${userToken}`,
			},
			body: JSON.stringify(body),
		},
		{ idempotent: false },
	);

	if (!response.ok) {
		const text = await response.text().catch(() => "unknown");
		throw new Error(
			`Descope Adaptive Connect failed (${response.status}): ${text}`,
		);
	}

	const data = (await response.json()) as { url?: string };
	if (!data.url) {
		throw new Error("Descope Adaptive Connect returned no URL");
	}
	return { url: data.url };
}
