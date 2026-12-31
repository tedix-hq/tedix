import { extractTediJwtClaims } from "@tedix/auth/types";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import {
	resolveAihM2mClientScopeContext,
	resolveAihM2mTediOrganizationId,
} from "./aih-m2m-scope-context";
import type { AihM2mClientScopeContext } from "./aih-m2m-client-registration";
import type { OAuthUserContext } from "./auth-descope";
import { externalAgentValidationFailureResponse } from "./external-agent-validation";
import type { MultiOrgMcpSelection } from "./human-mcp-grant-cache";
import { createMcpLogger } from "./log";
import {
	decideM2mAudiencePolicy,
	recordM2mTokenAudience,
} from "./m2m-token-audience";
import type { requestPhaseTimings } from "./mcp/phase-timings";
import {
	recordMcpAccessDenial,
	type McpAccessDenialReason,
} from "./mcp/security-decision";
import { authenticateExternalAgentSession } from "./request-auth-session";
import type { ResolvedApp } from "./resolution-types";
import {
	resolveTediProfileAuth,
	tediProfileFailureResponse,
	type TediProfileAuth,
} from "./tedi-profile-auth";

const log = createMcpLogger("mcp.auth");

export async function resolveRequestAihClient({
	request,
	hostname,
	env,
	ctx,
	earlyResolvedApp,
	authResult,
	mcpServerId,
	markAuth,
}: {
	request: Request;
	hostname: string;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	earlyResolvedApp: ResolvedApp | null;
	authResult: OAuthUserContext;
	mcpServerId: string | undefined;
	markAuth: (stage: string) => void;
}): Promise<
	| {
			aihM2mClient: AihM2mClientScopeContext | null;
			aihM2mTediProfileAuth: TediProfileAuth | null;
			tediClaims: ReturnType<typeof extractTediJwtClaims>["claims"];
	  }
	| Response
> {
	const jwtPayload = authResult.payload as Record<string, unknown>;
	let aihM2mTediProfileAuth: TediProfileAuth | null = null;
	let aihM2mClient: AihM2mClientScopeContext | null;
	try {
		aihM2mClient = mcpServerId
			? await resolveAihM2mClientScopeContext(env, jwtPayload, mcpServerId, {
					bearerToken:
						request.headers
							.get("Authorization")
							?.match(/^Bearer\s+(.+)$/i)?.[1] ??
						request.headers.get("X-API-Key") ??
						undefined,
					localTedi: authResult.localTedi,
					// Defense in depth (audit CC-2): bound a tedi client's
					// baked registration scopes to its current live D1
					// capability profile at request time, so a stale-broad
					// Descope client credential — e.g. a capability downgrade
					// that has not yet propagated to the client registration —
					// can never exceed the tedi's live profile. Resolved fresh
					// (uncached) and reused below for the scope header.
					resolveTediProfileScopes: async (tediId) => {
						aihM2mTediProfileAuth = await resolveTediProfileAuth(env, tediId);
						// A tedi without live authority gets no scopes; the
						// request is answered with its failure response below.
						return aihM2mTediProfileAuth.status === "active"
							? aihM2mTediProfileAuth.scopes
							: [];
					},
				})
			: null;
	} catch (error) {
		return externalAgentValidationFailureResponse(error);
	}
	const { claims: tediClaims, error: tediClaimError } = extractTediJwtClaims(
		authResult.payload,
	);
	if (authResult.m2mAudience) {
		const policy = decideM2mAudiencePolicy({
			policy: earlyResolvedApp?.metadata?.mcpConfig?.m2mAudiencePolicy,
			outcome: authResult.m2mAudience.outcome,
			resolvedClientId: aihM2mClient?.clientId,
			now: new Date(),
		});
		recordM2mTokenAudience(env, {
			audit: authResult.m2mAudience,
			payload: jwtPayload,
			clientResolved: aihM2mClient !== null,
			mcpServerId,
			appId: earlyResolvedApp?.app.id,
			appSlug: earlyResolvedApp?.app.slug,
			policy,
		});
		// Signature validation deferred the audience check for this
		// machine token. Require resource binding before accepting its
		// direct tedi claims, even when the audience policy is audit-only.
		const unboundDirectTedi =
			tediClaims !== null &&
			aihM2mClient === null &&
			authResult.m2mAudience.outcome !== "match";
		if (policy.reject || unboundDirectTedi) {
			if (earlyResolvedApp)
				await recordMcpAccessDenial({
					request,
					resolvedApp: earlyResolvedApp,
					env,
					ctx,
					reason: "authentication_failed",
					httpStatus: 401,
				});
			return new Response(
				JSON.stringify({
					error: "invalid_token",
					message: "Token audience does not name this MCP server.",
				}),
				{
					status: 401,
					headers: {
						"Content-Type": "application/json",
						"WWW-Authenticate": buildWwwAuthenticate(
							hostname,
							"invalid_token",
							"audience",
						),
					},
				},
			);
		}
	}
	markAuth("client");

	if (tediClaimError) {
		log.warn("Invalid tedi JWT claims", {
			event: "auth.tedi_claims_invalid",
			reason: tediClaimError,
		});
	}

	return { aihM2mClient, aihM2mTediProfileAuth, tediClaims };
}

export async function applyRequestAihClient({
	headers,
	env,
	ctx,
	earlyResolvedApp,
	aihM2mClient,
	aihM2mTediProfileAuth,
	mcpServerId,
	isFederatedWorkload,
	includeTenantPolicyPresence,
	phaseTimings,
	markAuth,
	recordAuthRefusal,
}: {
	headers: Headers;
	env: CloudflareEnv;
	ctx: ExecutionContext;
	earlyResolvedApp: ResolvedApp | null;
	aihM2mClient: AihM2mClientScopeContext;
	aihM2mTediProfileAuth: TediProfileAuth | null;
	mcpServerId: string | undefined;
	isFederatedWorkload: boolean;
	includeTenantPolicyPresence: boolean;
	phaseTimings: ReturnType<typeof requestPhaseTimings>;
	markAuth: (stage: string) => void;
	recordAuthRefusal: (
		reason: McpAccessDenialReason,
		response: Response,
	) => Response;
}): Promise<MultiOrgMcpSelection | Response | null> {
	// Descope AIH client-credentials tokens identify the registered
	// MCP client but do not currently include its scopes as JWT
	// claims. The registered client remains the authority for tedi
	// M2M callers, so hydrate scopes from the verified AIH client.
	headers.set("x-tedix-auth-credential-mode", "aih-m2m");
	if (aihM2mClient.clientId) {
		headers.set("x-tedix-auth-client-id", aihM2mClient.clientId);
	}
	if (aihM2mClient.externalAgent) {
		return authenticateExternalAgentSession({
			headers,
			env,
			ctx,
			earlyResolvedApp,
			clientRecordId: aihM2mClient.clientRecordId,
			scopes: aihM2mClient.scopes,
			externalAgentIdentity: aihM2mClient.externalAgent,
			mcpServerId,
			isFederatedWorkload,
			includeTenantPolicyPresence,
			phaseTimings,
			markAuth,
		});
	}
	headers.set("x-tedix-auth-type", "tedi");
	headers.set("x-tedix-auth-user-id", aihM2mClient.clientRecordId);
	const tediTag = aihM2mClient.tags.find((tag) => tag.startsWith("tedi:"));
	const m2mTediId = tediTag ? tediTag.slice(5) : null;
	if (m2mTediId) {
		const liveM2mTediAuth =
			aihM2mTediProfileAuth ?? (await resolveTediProfileAuth(env, m2mTediId));
		if (liveM2mTediAuth.status !== "active") {
			return recordAuthRefusal(
				"tedi_profile_validation_failed",
				tediProfileFailureResponse(liveM2mTediAuth, "aih-m2m"),
			);
		}
		const organizationId = resolveAihM2mTediOrganizationId({
			liveOrganizationId: liveM2mTediAuth.orgId,
			servedAppOrganizationId: earlyResolvedApp?.app.organizationId,
		});
		if (organizationId) {
			headers.set("x-tedix-auth-org-id", organizationId);
		} else {
			// Never retain the platform Descope tenant from the M2M JWT as
			// customer data authority when neither trusted source resolved.
			headers.delete("x-tedix-auth-org-id");
		}
		headers.set("x-tedix-auth-tedi-id", m2mTediId);
		if (liveM2mTediAuth.selfSkillTediSlug)
			headers.set(
				"x-tedix-auth-self-skill-tedi-slug",
				encodeURIComponent(liveM2mTediAuth.selfSkillTediSlug),
			);
		if (liveM2mTediAuth.mcpEndpoints !== undefined)
			headers.set(
				"x-tedix-auth-mcp-endpoints",
				JSON.stringify(liveM2mTediAuth.mcpEndpoints),
			);
	}
	// A tedi M2M grant is bound to this exact AIH server. Its effective
	// scopes are the intersection of the registered client's scopes
	// and the current D1 capability profile, resolved during hydration.
	headers.set("x-tedix-auth-scopes", aihM2mClient.scopes.join(" "));
	return null;
}
