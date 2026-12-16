import { DESCOPE_SESSION_COOKIE, readCookieHeader } from "@tedix/auth/web";
import {
	buildConnectionProviderMaps,
	listConnectionProviders,
} from "@tedix/db/queries/connection-providers";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { getTediOrganizationId } from "@tedix/db/queries/tedi-reads";
import {
	type BaseContext,
	ErrorCodes,
	createError,
	createReasonedError,
} from "../../orpc";
import { collectReferencedProviders } from "./provider-registration";
import {
	chooseEffectiveConsentScopes,
	normalizeRequestedScopes,
} from "./url-and-scopes";

export function requireUserId(context: BaseContext): string {
	const userId = context.user?.sub;
	if (!userId) {
		throw createError(ErrorCodes.UNAUTHORIZED, "User identity required");
	}
	return userId;
}

export async function resolveConnectionConsentScopes(input: {
	db: BaseContext["db"];
	orgId: string;
	providerId: string;
	requestedScopes?: string | string[];
}): Promise<string[] | undefined> {
	const requestedScopes = normalizeRequestedScopes(input.requestedScopes);
	if (requestedScopes) return requestedScopes;

	const [referenced, providers] = await Promise.all([
		collectReferencedProviders(input.db, input.orgId, {
			includeToolReferences: false,
		}),
		listConnectionProviders(input.db),
	]);
	const { byDescopeAppId } = buildConnectionProviderMaps(providers);
	return chooseEffectiveConsentScopes({
		connectionScopes: referenced.connectionScopes.get(input.providerId),
		credentialProfile: referenced.credentialProfiles.get(input.providerId),
		provider: byDescopeAppId.get(input.providerId),
	});
}

/**
 * Resolve the Descope tenant ID for a given tedi.
 * Looks up the tedi's organization, then returns the org's descopeTenantId.
 * Also verifies that the authenticated tedi matches the requested tediId (if auth type is "tedi").
 */
export async function resolveTediTenantId(
	context: BaseContext,
	tediId: string,
): Promise<{
	organizationId: string;
	descopeTenantId: string;
}> {
	// Guard: if authenticated via tedi access key, verify the tedi matches
	if (
		context.authType === "tedi" &&
		context.tediId &&
		context.tediId !== tediId
	) {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"tedi_key_mismatch",
			"Tedi access key does not match the requested tediId",
		);
	}

	// Look up the tedi's organization
	const tediOrgId = await getTediOrganizationId(context.db, tediId);
	if (!tediOrgId) {
		throw createError(ErrorCodes.NOT_FOUND, `Tedi ${tediId} not found`);
	}

	// Verify org ownership: the authenticated org must match the tedi's org
	if (context.organizationId && context.organizationId !== tediOrgId) {
		throw createReasonedError(
			ErrorCodes.FORBIDDEN,
			"tedi_org_mismatch",
			"Tedi does not belong to the authenticated organization",
		);
	}

	// Get the organization to find its Descope tenant ID
	const org = await getOrganizationById(context.db, tediOrgId);
	if (!org) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			`Organization ${tediOrgId} not found for tedi`,
		);
	}
	if (!org.descopeTenantId) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"Organization does not have a Descope tenant configured",
		);
	}
	return {
		organizationId: tediOrgId,
		descopeTenantId: org.descopeTenantId,
	};
}

/**
 * Resolve the raw Descope user JWT for an Adaptive Connect call.
 *
 * Descope's connect endpoint is called as `Bearer {projectId}:{userToken}` and
 * must act AS the user, so it needs that user's own session JWT — a management
 * key cannot stand in.
 *
 * Direct bearer callers send it in `Authorization`. Browser user-session
 * callers, including Tedix OS, arrive through a trusted Worker boundary that
 * canonicalizes the host-only product session to the `DS` cookie before
 * forwarding. `orpc.ts` authenticates that same cookie as the user, so reading
 * its JWT here grants no authority the caller did not already hold.
 *
 * Returns null when neither source yields something JWT-shaped, leaving the
 * caller to raise its own 401 rather than handing Descope a junk credential.
 */
export function resolveAdaptiveConnectUserToken(
	headers: Headers,
): string | null {
	const authHeader =
		headers.get("Authorization") ?? headers.get("authorization");
	const bearer = authHeader?.startsWith("Bearer ") ? authHeader.slice(7) : null;
	if (bearer?.startsWith("eyJ")) return bearer;
	const cookieToken = readCookieHeader(
		headers.get("Cookie") ?? headers.get("cookie"),
		DESCOPE_SESSION_COOKIE,
	);
	return cookieToken?.startsWith("eyJ") ? cookieToken : null;
}
