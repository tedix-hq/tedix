import { missingConnectionScopes } from "@tedix/api-contract/utils/connection-scopes";
import {
	ConnectionTokenLookupError,
	connectionRefreshState,
	extractAccessToken,
	isMissingToken,
	isNamedConnectionExternalIdentifier,
} from "./connection-token-errors.ts";
import {
	fetchConnectionToken,
	fetchTenantConnectionToken,
	type ConnectionToken,
} from "./connections.ts";
import type { DescopeClient } from "./descope.ts";

export function tokenCoversScopes(
	token: ConnectionToken | null,
	requiredScopes: string[],
): token is ConnectionToken {
	if (!token || (!token.accessToken && !token.reconnectNeeded)) return false;
	if (requiredScopes.length === 0) return true;
	return (
		missingConnectionScopes(requiredScopes, token.scopes ?? []).length === 0
	);
}

/**
 * Check for an explicit vault miss without using a returned credential.
 * An expired token, missing scopes, or an unavailable vault is not absence.
 */
export async function isPersonalConnectionAbsent(
	client: DescopeClient,
	appId: string,
	userId: string,
	tenantId?: string,
): Promise<boolean> {
	try {
		const response = await client.management.outboundApplication.fetchToken(
			appId,
			userId,
			tenantId,
			{ forceRefresh: false, withRefreshToken: false },
		);
		return (
			!response.ok && isMissingToken(response.code, response.error?.errorCode)
		);
	} catch {
		return false;
	}
}

/**
 * Fetch a connection token filtered by required scopes.
 * Uses Descope's Outbound Application API with scope-based token selection.
 *
 * @param client - Descope management client
 * @param appId - The connected app ID
 * @param userId - The Descope user ID
 * @param scopes - Required OAuth scopes
 * @param tenantId - Optional tenant ID
 * @returns Connection token data or null if not found/insufficient scopes
 */
export async function fetchConnectionTokenByScopes(
	client: DescopeClient,
	appId: string,
	userId: string,
	scopes: string[],
	tenantId?: string,
): Promise<ConnectionToken | null> {
	let lookupFailure: ConnectionTokenLookupError | undefined;
	const fetchFallback = async () => {
		const fallback = await fetchConnectionToken(
			client,
			appId,
			userId,
			tenantId,
		);
		if (tokenCoversScopes(fallback, scopes)) return fallback;
		if (lookupFailure) throw lookupFailure;
		return null;
	};

	try {
		const response =
			await client.management.outboundApplication.fetchTokenByScopes(
				appId,
				userId,
				scopes,
				{ withRefreshToken: false },
				tenantId,
			);

		if (!response.ok || !response.data) {
			if (!isMissingToken(response.code, response.error?.errorCode))
				lookupFailure = new ConnectionTokenLookupError(response.code, {
					lookupKind: "user_scoped",
					upstreamCode: response.error?.errorCode,
				});
			return fetchFallback();
		}

		const token = response.data;
		if (
			(token.tenantId || undefined) !== tenantId ||
			isNamedConnectionExternalIdentifier(
				(token as unknown as Record<string, unknown>).externalIdentifier,
			)
		)
			return fetchFallback();
		const accessToken = extractAccessToken(token.accessToken ?? "");

		if (!accessToken && !connectionRefreshState(token).reconnectNeeded)
			return fetchFallback();

		return {
			id: token.id,
			accessToken,
			expiresAt: Number(token.accessTokenExpiry) || undefined,
			...connectionRefreshState(token),
			scopes: token.scopes,
		};
	} catch (error) {
		lookupFailure =
			error instanceof ConnectionTokenLookupError
				? error
				: new ConnectionTokenLookupError(undefined, {
						lookupKind: "user_scoped",
					});
	}

	// Descope can return 404 for scope-filtered lookup even when fetchToken()
	// returns a live token with the required scopes. Keep the runtime strict by
	// validating the fallback token locally before returning it.
	return fetchFallback();
}

/**
 * Fetch a tenant-scoped connection token filtered by scopes.
 * Used for tedi-operated connections that require specific OAuth scopes.
 *
 * @param client - Descope management client
 * @param appId - The connected app ID
 * @param tenantId - Descope tenant ID (organization-level)
 * @param scopes - Required OAuth scopes
 * @param fetchLatest - Optional shared latest-token lookup, so callers checking
 *   several scope sets for one app and tenant fetch the fallback once
 * @returns Connection token data or null if not found/insufficient scopes
 */
export async function fetchTenantConnectionTokenByScopes(
	client: DescopeClient,
	appId: string,
	tenantId: string,
	scopes: string[],
	fetchLatest: () => Promise<ConnectionToken | null> = () =>
		fetchTenantConnectionToken(client, appId, tenantId),
): Promise<ConnectionToken | null> {
	let lookupFailure: ConnectionTokenLookupError | undefined;
	const fetchFallback = async () => {
		const fallback = await fetchLatest();
		if (tokenCoversScopes(fallback, scopes)) return fallback;
		if (lookupFailure) throw lookupFailure;
		return null;
	};

	try {
		const response =
			await client.management.outboundApplication.fetchTenantTokenByScopes(
				appId,
				tenantId,
				scopes,
				{ withRefreshToken: false },
			);

		if (!response.ok || !response.data) {
			if (!isMissingToken(response.code, response.error?.errorCode))
				lookupFailure = new ConnectionTokenLookupError(response.code, {
					lookupKind: "tenant_scoped",
					upstreamCode: response.error?.errorCode,
				});
			return fetchFallback();
		}

		const token = response.data;
		if (
			isNamedConnectionExternalIdentifier(
				(token as unknown as Record<string, unknown>).externalIdentifier,
			)
		)
			return null;
		const accessToken = extractAccessToken(token.accessToken ?? "");

		if (!accessToken && !connectionRefreshState(token).reconnectNeeded) {
			return fetchFallback();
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
		lookupFailure =
			error instanceof ConnectionTokenLookupError
				? error
				: new ConnectionTokenLookupError(undefined, {
						lookupKind: "tenant_scoped",
					});
	}

	return fetchFallback();
}
