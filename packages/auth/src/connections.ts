/**
 * Latest user and tenant credentials from Descope Token Vault.
 * Requires a Descope management client; only use in apps/api.
 */
import {
	ConnectionTokenLookupError,
	connectionRefreshState,
	extractAccessToken,
	isMissingToken,
	isNamedConnectionExternalIdentifier,
} from "./connection-token-errors.ts";
import type { DescopeClient } from "./descope.ts";

export interface ConnectionToken {
	/** Descope token ID (used for deletion via deleteTokenById) */
	id?: string;
	/** OAuth access token or API key */
	accessToken: string;
	/** Token expiration timestamp (unix seconds), if available */
	expiresAt?: number;
	/** The vault could not refresh this grant; never use it for a tool call. */
	reconnectNeeded?: boolean;
	/** OAuth scopes granted, if available */
	scopes?: string[];
	/** Native vault account selector, not a display label. */
	externalIdentifier?: string;
	/** Provider subject observed on this grant; not a Tedix authorization identity. */
	tokenSub?: string;
}

/**
 * Fetch a connection token for a specific app and user.
 * Uses Descope's Outbound Application API to retrieve stored OAuth tokens.
 *
 * @param client - Descope management client
 * @param appId - The connected app ID (Descope outbound app ID)
 * @param userId - The Descope user ID
 * @param tenantId - Optional tenant ID for tenant-scoped connections
 * @returns Connection token data or null if not found
 */
export async function fetchConnectionToken(
	client: DescopeClient,
	appId: string,
	userId: string,
	tenantId?: string,
): Promise<ConnectionToken | null> {
	try {
		const response = await client.management.outboundApplication.fetchToken(
			appId,
			userId,
			tenantId,
			{ forceRefresh: false },
		);

		if (!response.ok) {
			if (isMissingToken(response.code, response.error?.errorCode)) return null;
			throw new ConnectionTokenLookupError(response.code, {
				lookupKind: "user_latest",
				upstreamCode: response.error?.errorCode,
			});
		}
		if (!response.data)
			throw new ConnectionTokenLookupError(undefined, {
				lookupKind: "user_latest",
			});

		const token = response.data;
		// Personal credentials associated with a tenant cannot satisfy an
		// unscoped lookup or a lookup for another tenant.
		if ((token.tenantId || undefined) !== tenantId) return null;
		// Latest-token selection is not an unlabeled-account selector. Never
		// accidentally serve a newly named slot through the legacy default path.
		if (
			isNamedConnectionExternalIdentifier(
				(token as unknown as Record<string, unknown>).externalIdentifier,
			)
		)
			return null;
		const accessToken = extractAccessToken(token.accessToken ?? "");

		// Descope may return ok=true with empty token data when the connection
		// exists but has no live token (e.g., after disconnect). Treat that as
		// "no token" so callers don't render stale "connected" status.
		if (!accessToken && !connectionRefreshState(token).reconnectNeeded) {
			return null;
		}

		const tokenSub = (token as unknown as Record<string, unknown>).tokenSub;
		return {
			id: token.id,
			accessToken,
			expiresAt: Number(token.accessTokenExpiry) || undefined,
			...connectionRefreshState(token),
			scopes: token.scopes,
			...(typeof tokenSub === "string" && tokenSub ? { tokenSub } : {}),
		};
	} catch (error) {
		throw error instanceof ConnectionTokenLookupError
			? error
			: new ConnectionTokenLookupError(undefined, {
					lookupKind: "user_latest",
				});
	}
}

/**
 * Fetch a connection token scoped to a tenant (organization).
 * Used for tedi-operated connections where the token belongs to the org, not a specific user.
 *
 * @param client - Descope management client
 * @param appId - The connected app ID (Descope outbound app ID)
 * @param tenantId - Descope tenant ID (organization-level)
 * @returns Connection token data or null if not found
 */
export async function fetchTenantConnectionToken(
	client: DescopeClient,
	appId: string,
	tenantId: string,
): Promise<ConnectionToken | null> {
	try {
		const response =
			await client.management.outboundApplication.fetchTenantToken(
				appId,
				tenantId,
				{ forceRefresh: false },
			);

		if (!response.ok) {
			if (isMissingToken(response.code, response.error?.errorCode)) return null;
			throw new ConnectionTokenLookupError(response.code, {
				lookupKind: "tenant_latest",
				upstreamCode: response.error?.errorCode,
			});
		}
		if (!response.data)
			throw new ConnectionTokenLookupError(undefined, {
				lookupKind: "tenant_latest",
			});

		const token = response.data;
		if (
			isNamedConnectionExternalIdentifier(
				(token as unknown as Record<string, unknown>).externalIdentifier,
			)
		)
			return null;
		const accessToken = extractAccessToken(token.accessToken ?? "");

		// Descope may return ok=true with empty token data when the connection
		// exists but has no live token (e.g., after disconnect). Treat that as
		// "no token" so callers don't render stale "connected" status.
		if (!accessToken && !connectionRefreshState(token).reconnectNeeded) {
			return null;
		}

		const tokenSub = (token as unknown as Record<string, unknown>).tokenSub;
		return {
			id: token.id,
			...(typeof tokenSub === "string" && tokenSub ? { tokenSub } : {}),
			accessToken,
			expiresAt: Number(token.accessTokenExpiry) || undefined,
			...connectionRefreshState(token),
			scopes: token.scopes,
		};
	} catch (error) {
		throw error instanceof ConnectionTokenLookupError
			? error
			: new ConnectionTokenLookupError(undefined, {
					lookupKind: "tenant_latest",
				});
	}
}
