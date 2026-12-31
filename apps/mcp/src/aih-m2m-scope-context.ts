import { callRpc, serviceBindingFetch } from "@tedix/api-client/internal";
import { isDescopeUserSubject } from "@tedix/auth/external-identity";
import type { LocalTediClaims } from "@tedix/auth/local-tedi-token";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";
import { extractJwtScopes, type JWTPayload } from "@tedix/auth/types";
import { federatedWorkloadCredentialId } from "@tedix/auth/workload-identity";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import { readAihM2mClientRegistration } from "./aih-m2m-client-cache";
import type { AihM2mClientScopeContext } from "./aih-m2m-client-registration";
import { getPayloadString } from "./m2m-token-audience";

/**
 * Intersect a registered AIH client's scopes with the tedi's live D1 profile.
 * Neither source can widen the other. Preserve client scope order and discard
 * duplicates.
 */
export function intersectScopes(
	clientScopes: readonly string[],
	profileScopes: readonly string[],
): string[] {
	const profileSet = new Set(profileScopes);
	return [...new Set(clientScopes)].filter(
		(scope) =>
			profileSet.has(scope) ||
			(scope === "connections.read" && hasScope([...profileScopes], scope)),
	);
}

/**
 * AIH M2M tokens for tedis are issued under the platform Descope tenant, so
 * their JWT tenant is identity-provider metadata rather than the customer's
 * Tedix organization. Bind the request to the tedi's live D1 organization,
 * falling back only to the served app's already-resolved organization.
 */
export function resolveAihM2mTediOrganizationId(input: {
	liveOrganizationId?: string | null;
	servedAppOrganizationId?: string | null;
}): string | null {
	return input.liveOrganizationId ?? input.servedAppOrganizationId ?? null;
}

function shouldAttemptAihM2mScopeHydration(
	payload: Record<string, unknown>,
): boolean {
	// Descope normalizes the issuer to the project id, so use the registered
	// AIH client lookup to distinguish machine credentials. Human consent
	// tokens skip this lookup and must pass the human grant check instead.
	if (
		getPayloadString(payload, "dci") &&
		(getPayloadString(payload, "tedixConsentRevision") ||
			// Repeat sign-ins carry the provider consent and user subject but
			// no Tedix revision. Their authority still comes from the live grant.
			(payload.token_type === "access_token" &&
				isDescopeUserSubject(payload.sub)))
	)
		return false;
	const hasClientId =
		Boolean(getPayloadString(payload, "client_id")) ||
		Boolean(getPayloadString(payload, "azp"));
	return hasClientId && Boolean(getPayloadString(payload, "sub"));
}

export interface ResolveAihM2mClientScopeOptions {
	/** The exact bearer already authenticated by validateAuth. Never cached. */
	bearerToken?: string;
	/** A local copy's verified credential, which carries its own registration. */
	localTedi?: LocalTediClaims;
	/**
	 * Resolve the tedi's current D1 capability-profile scopes on each request.
	 * If the profile is missing, return `[]`; the client registration cannot
	 * stand in for live D1 authority.
	 */
	resolveTediProfileScopes?: (tediId: string) => Promise<readonly string[]>;
}

function localTediRegistration({
	tediId,
	scopes,
}: LocalTediClaims): AihM2mClientScopeContext {
	return {
		clientRecordId: `local-tedi:${tediId}`,
		tags: [`tedi:${tediId}`],
		scopes,
		tediId,
	};
}

async function readRegisteredClient(
	env: CloudflareEnv,
	payload: Record<string, unknown>,
	mcpServerId: string,
): Promise<AihM2mClientScopeContext | null> {
	if (!shouldAttemptAihM2mScopeHydration(payload)) {
		return null;
	}

	const subject = getPayloadString(payload, "sub");
	// `azp` is canonical; some SDK-normalized issuers use `client_id`.
	const authorizedParty =
		getPayloadString(payload, "azp") ?? getPayloadString(payload, "client_id");
	if (!subject && !authorizedParty) return null;

	return readAihM2mClientRegistration(
		env,
		mcpServerId,
		subject,
		authorizedParty,
	);
}

/**
 * Hydrate the authenticated machine credential's scopes for edge enforcement.
 * Only the client registration lookup is cached; the live tedi profile is
 * applied per request.
 */
export async function resolveAihM2mClientScopeContext(
	env: CloudflareEnv,
	payload: Record<string, unknown>,
	mcpServerId: string,
	options?: ResolveAihM2mClientScopeOptions,
): Promise<AihM2mClientScopeContext | null> {
	if (!env.DESCOPE_PROJECT_ID || !mcpServerId) {
		return null;
	}

	if (payload.iss === "tedix:token-exchange") {
		if (!options?.bearerToken) throw new Error("Missing session bearer");
		const claims = await verifyExchangedToken(options.bearerToken, {
			secret: env.PLATFORM_SERVICE_TOKEN,
			audience: String(payload.aud),
		});
		const sessionId = claims.sub.replace(/^external-agent-session:/, "");
		const principalId = claims.act.sub.replace(/^external-agent:/, "");
		if (
			!claims.sub.startsWith("external-agent-session:") ||
			!claims.act.sub.startsWith("external-agent:") ||
			claims.act.act
		) {
			throw new Error("Invalid external-agent exchange subject");
		}
		return {
			clientId: claims.act.sub,
			clientRecordId: `session:${claims.jti}`,
			tags: [],
			scopes: claims.scopes,
			externalAgent: {
				organizationId: claims.organizationId,
				principalId,
				sessionId,
			},
		};
	}

	if (payload.tedixWorkloadFederation === true) {
		const clientId =
			getPayloadString(payload, "azp") ??
			getPayloadString(payload, "client_id");
		if (!options?.bearerToken || !clientId)
			throw new Error("Missing federated bearer binding");
		const clientRecordId = await federatedWorkloadCredentialId(
			options.bearerToken,
		);
		const resolved = await callRpc<{
			principal: { id: string; organizationId: string };
			session: { id: string };
			allowedScopes: string[];
		}>(
			"externalAgentIdentity/resolveFederatedSessionAuth",
			{ clientRecordId, mcpServerId, clientId },
			{
				apiUrl: "https://api",
				fetch: serviceBindingFetch(env.API_SERVICE),
				headers: { "X-Service-Binding": "true" },
			},
		);
		return {
			clientId,
			clientRecordId,
			tags: [],
			scopes: extractJwtScopes(payload as JWTPayload).filter((scope) =>
				resolved.allowedScopes.includes(scope),
			),
			externalAgent: {
				organizationId: resolved.principal.organizationId,
				principalId: resolved.principal.id,
				sessionId: resolved.session.id,
			},
		};
	}

	const registration = options?.localTedi
		? localTediRegistration(options.localTedi)
		: await readRegisteredClient(env, payload, mcpServerId);
	if (!registration?.tediId || !options?.resolveTediProfileScopes) {
		return registration;
	}

	const profileScopes = await options.resolveTediProfileScopes(
		registration.tediId,
	);
	return {
		...registration,
		scopes: intersectScopes(registration.scopes, profileScopes),
		tediProfileScopes: [...profileScopes],
	};
}
