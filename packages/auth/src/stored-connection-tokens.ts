import {
	isMissingToken,
	isNamedConnectionExternalIdentifier,
} from "./connection-token-errors.ts";
import { assertDescopeOk } from "./descope-connection-management.ts";
import type { DescopeClient } from "./descope.ts";

/**
 * Delete stored connection tokens for a user/app combination.
 * Uses Descope's Outbound Application API for token deletion.
 *
 * At least one of appId or userId must be provided.
 * Token deletion cannot be undone.
 *
 * @param client - Descope management client
 * @param appId - Optional app ID (if omitted, deletes all connections for user)
 * @param userId - Optional user ID (if omitted, deletes all connections for app)
 * @throws Error if neither appId nor userId is provided
 */
export async function deleteConnectionTokens(
	client: DescopeClient,
	appId?: string,
	userId?: string,
): Promise<void> {
	if (!appId && !userId) {
		throw new Error(
			"deleteConnectionTokens requires at least one of appId or userId",
		);
	}

	try {
		assertDescopeOk(
			await client.management.outboundApplication.deleteUserTokens(
				appId,
				userId,
			),
			"outboundApplication.deleteUserTokens",
		);
	} catch (error) {
		console.error("[Auth] deleteConnectionTokens failed:", error);
		throw error;
	}
}

/**
 * Delete the default token for a tenant/app combination.
 *
 * The Descope SDK has no direct tenant token deletion method.
 * Strategy: fetch the tenant token to get its ID, then delete by ID.
 * Returns false if no token is stored or the latest token belongs to a named
 * account. Fails if a default token has no ID.
 *
 * @param client - Descope management client
 * @param appId - The outbound app ID whose tokens should be deleted
 * @param tenantId - Descope tenant ID for the organization
 */
export async function deleteTenantTokens(
	client: DescopeClient,
	appId: string,
	tenantId: string,
): Promise<boolean> {
	try {
		const response =
			await client.management.outboundApplication.fetchTenantToken(
				appId,
				tenantId,
				{ withRefreshToken: false },
			);

		if (isMissingToken(response.code, response.error?.errorCode)) return false;
		assertDescopeOk(response, "outboundApplication.fetchTenantToken");
		const token = response.data;
		if (
			token &&
			"externalIdentifier" in token &&
			isNamedConnectionExternalIdentifier(token.externalIdentifier)
		)
			return false;
		if (!token?.id)
			throw new Error("Tenant token has no ID; deletion cannot be confirmed");
		assertDescopeOk(
			await client.management.outboundApplication.deleteTokenById(token.id),
			"outboundApplication.deleteTokenById",
		);
		return true;
	} catch (error) {
		console.error("[Auth] deleteTenantTokens failed:", error);
		throw error;
	}
}

/**
 * List outbound app IDs for which a user currently has a valid stored token.
 * Returns `null` when Descope cannot answer, so callers can fall back to legacy
 * per-app token probes without hiding connections during a transient API issue.
 *
 * Deliberately does not pass a tenantId to Descope: outbound apps here are
 * project-level (not tenant-scoped), so their stored user tokens aren't
 * tenant-indexed. Filtering by tenantId makes Descope return an empty (but
 * `ok: true`) list for every such app, which would silently hide every real
 * connection instead of surfacing a lookup failure.
 */
export async function listUserConnectedAppIds(
	client: DescopeClient,
	userId: string,
): Promise<Set<string> | null> {
	try {
		const response =
			await client.management.outboundApplication.listAppsWithUserToken(userId);
		if (!response.ok || !response.data) return null;
		return new Set(response.data.filter(Boolean));
	} catch (error) {
		console.warn("[Auth] listUserConnectedAppIds failed:", error);
		return null;
	}
}
