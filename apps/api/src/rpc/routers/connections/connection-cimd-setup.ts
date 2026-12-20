import {
	buildCimdAuthorizationUrl,
	generatePkceVerifier,
	sealOutboundMcpOAuthState,
} from "@tedix/auth/oauth-cimd-state";
import {
	TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID,
	TEDIX_OUTBOUND_MCP_OAUTH_REDIRECT_URI,
} from "@tedix/auth/oauth-client-registration";
import { getConnectionProviderById } from "@tedix/db/queries/connection-providers";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { loadExistingStaticOAuthProvider } from "./provider-registration";
import { getUrlParam } from "./url-and-scopes";

export async function buildCimdConnectionSetup({
	context,
	provider,
	appId,
	orgId,
	userId,
	personal,
	redirectUrl,
	requestedScopes,
}: {
	context: Pick<BaseContext, "db" | "env">;
	provider: NonNullable<
		Awaited<ReturnType<typeof loadExistingStaticOAuthProvider>>
	>;
	appId: string;
	orgId: string;
	userId: string;
	personal: boolean;
	redirectUrl: string;
	requestedScopes: string[] | undefined;
}) {
	const organization = await getOrganizationById(context.db, orgId);
	if (!organization?.descopeTenantId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Organization has no Descope tenant binding",
		);
	}
	if (!provider.authorizationUrl || !provider.tokenUrl) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"CIMD provider is missing authorization or token endpoint",
		);
	}
	const pinned = await getConnectionProviderById(context.db, appId);
	if (!pinned?.pinnedIssuer) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"CIMD provider has no validated issuer pin",
		);
	}
	const resource = getUrlParam(
		provider.authorizationUrlParams ?? [],
		"resource",
	);
	if (!resource) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"CIMD provider has no RFC 8707 resource binding",
		);
	}
	const verifier = generatePkceVerifier();
	const state = await sealOutboundMcpOAuthState(
		{
			appId,
			organizationId: orgId,
			tenantId: organization.descopeTenantId,
			...(personal ? { userId } : {}),
			grantedBy: userId,
			expectedIssuer: pinned.pinnedIssuer,
			issSupported: pinned.authorizationResponseIssSupported === true,
			tokenUrl: provider.tokenUrl,
			resource,
			redirectUrl,
			codeVerifier: verifier,
			scopes: requestedScopes ?? [],
		},
		context.env.SECRETS_MASTER_KEY,
	);
	return {
		redirectUrl: await buildCimdAuthorizationUrl({
			authorizationUrl: provider.authorizationUrl,
			clientId: TEDIX_OUTBOUND_MCP_OAUTH_CLIENT_ID,
			redirectUri: TEDIX_OUTBOUND_MCP_OAUTH_REDIRECT_URI,
			state,
			codeVerifier: verifier,
			scopes: requestedScopes ?? [],
			additionalParams: provider.authorizationUrlParams,
		}),
		state,
	};
}
