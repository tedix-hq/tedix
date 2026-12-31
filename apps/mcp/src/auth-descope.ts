import { isDelegatedMcpToken } from "@tedix/auth/delegated-mcp-token";
import { isTokenExpired, validateToken } from "@tedix/auth/jwt";
import { TokenValidationError } from "@tedix/auth/jwt-errors";
import { resolveLocalDemoUser } from "@tedix/auth/local-demo";
import {
	isLocalTediToken,
	type LocalTediClaims,
} from "@tedix/auth/local-tedi-token";
import { mcpAccessTokenDigest } from "@tedix/auth/mcp-installation-revocation";
import {
	DESCOPE_MANAGEMENT_BASE_URL,
	extractJwtScopes,
	getTenantId,
	isPlatformAdmin,
	type JWTPayload,
} from "@tedix/auth/types";
import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { jwtValidationFailureResponse } from "./auth-challenge";
import {
	isExchangedToken,
	isTrustedBrowserBridge,
	parseBearerToken,
	readAuthHeader,
} from "./auth-token";
import { createMcpLogger } from "./log";
import {
	auditM2mTokenAudience,
	type M2mAudienceAudit,
	readAihClientCredentialsIssuer,
} from "./m2m-token-audience";
import { extractRequiredScopes } from "./mcp-tool-scopes";

const authLog = createMcpLogger("mcp.auth.jwt");
const BROWSER_CAPABILITY_SCOPES = new Set<string>(CAPABILITY_SCOPES);

export interface OAuthUserContext {
	type: "oauth";
	/** Set only by verified credential-free loopback authentication, never headers. */
	localDemo?: true;
	/** A tedi in a local copy of Tedix, from its verified credential only. */
	localTedi?: LocalTediClaims;
	userId?: string;
	organizationId?: string;
	email?: string;
	clientId?: string;
	scopes?: string[];
	payload: JWTPayload;
	/** Set after signature verification for a repeat human sign-in. */
	accessTokenDigest?: string;
	/** Set for validated AIH client-credentials tokens with a resource to measure. */
	m2mAudience?: M2mAudienceAudit;
}

export interface DescopeAuthOptions {
	toolScopes?: Record<string, string[]>;
	expectedAudience?: string;
	mcpServerId?: string;
}

export async function validateDescopeToken(
	token: string,
	request: Request,
	env: CloudflareEnv,
	hostname: string,
	options?: DescopeAuthOptions,
): Promise<OAuthUserContext | Response> {
	if (!env.DESCOPE_PROJECT_ID) {
		authLog.error("identity provider is not configured for JWT validation", {
			event: "jwt.not_configured",
			outcome: "misconfigured",
			reason: "descope_project_id_missing",
		});
		return new Response(JSON.stringify({ error: "OAuth not configured" }), {
			status: 503,
			headers: { "Content-Type": "application/json" },
		});
	}

	const requiredScopes = await extractRequiredScopes(
		request,
		options?.toolScopes,
	);
	const aihIssuer = options?.mcpServerId
		? readAihClientCredentialsIssuer(token)
		: null;
	try {
		if (
			aihIssuer?.startsWith(`${DESCOPE_MANAGEMENT_BASE_URL}/v1/apps/agentic/`)
		) {
			throw new TokenValidationError(
				"Unsupported AIH client-credentials issuer",
				"CLAIM_VALIDATION_FAILED",
			);
		}
		const payload = await validateToken(token, {
			projectId: env.DESCOPE_PROJECT_ID,
			baseUrl: env.DESCOPE_BASE_URL,
			audience: aihIssuer ? undefined : options?.expectedAudience,
			allowTediJwt: true, // Tedi JWTs are valid callers on MCP endpoints
			// Enforced `aud` is already measured per-token below for M2M; this
			// adds the issuer-equality measurement to the same surface.
			auditClaims: {
				surface: "mcp:edge",
				expected: [options?.expectedAudience ?? env.DESCOPE_PROJECT_ID],
			},
		});
		// The edge records this before applying its machine audience policy.
		const m2mAudience =
			aihIssuer && options?.expectedAudience
				? auditM2mTokenAudience(payload, options.expectedAudience)
				: undefined;

		const trustedBrowserBridge = isTrustedBrowserBridge(request.headers);
		let scopes = extractJwtScopes(payload);
		if (
			trustedBrowserBridge &&
			scopes.length === 0 &&
			!payload.client_id &&
			!payload.azp &&
			payload.entityType !== "tedi"
		) {
			scopes = (request.headers.get("X-Tedix-Browser-Scopes") ?? "")
				.split(/\s+/)
				.filter((scope) => BROWSER_CAPABILITY_SCOPES.has(scope));
		}
		if (
			trustedBrowserBridge &&
			!scopes.some((scope) => scope === "*" || scope.startsWith("mcp:"))
		) {
			authLog.warn("Browser session has no MCP capability grant", {
				event: "browser_bridge.scope_unavailable",
				outcome: "denied",
				platformAdmin: isPlatformAdmin(payload),
				scopeCount: scopes.length,
				hasClientId: Boolean(payload.client_id),
				hasAuthorizedParty: Boolean(payload.azp),
				isTedi: payload.entityType === "tedi",
			});
		}

		return {
			type: "oauth",
			userId: payload.sub,
			organizationId: getTenantId(payload),
			email: payload.email,
			clientId: payload.client_id,
			scopes: scopes.length > 0 ? scopes : undefined,
			payload,
			...(payload.token_type === "access_token" &&
			payload.dci &&
			payload.tedixConsentRevision === undefined &&
			payload.tedixSelectedOrganizations === undefined
				? { accessTokenDigest: await mcpAccessTokenDigest(token) }
				: {}),
			...(m2mAudience ? { m2mAudience } : {}),
		};
	} catch (error) {
		return jwtValidationFailureResponse(
			request,
			hostname,
			error,
			requiredScopes,
		);
	}
}

/**
 * Reject an identity-provider JWT whose `exp` passed more than the clock-skew
 * allowance ago, using the token alone. The caller runs this before it
 * resolves the app, so a client retrying with a stale token costs no
 * apps/api lookup. Every other token, and every check that needs the app's
 * audience or signing configuration, still goes through validateAuth.
 */
export function rejectExpiredJwt(
	request: Request,
	env: CloudflareEnv,
	hostname: string,
): Response | null {
	if (!env.DESCOPE_PROJECT_ID || isServiceBinding(request.headers)) return null;
	const token = parseBearerToken(readAuthHeader(request.headers));
	// Exchanged, delegated and local tokens have their own verifiers.
	if (
		!token?.startsWith("eyJ") ||
		isDelegatedMcpToken(token) ||
		isLocalTediToken(token) ||
		isExchangedToken(token) ||
		isTokenExpired(token) !== true ||
		resolveLocalDemoUser({
			environment: env.ENVIRONMENT,
			projectId: env.DESCOPE_PROJECT_ID,
			token,
			url: request.url,
		})
	)
		return null;
	return jwtValidationFailureResponse(
		request,
		hostname,
		new TokenValidationError("Token has expired", "TOKEN_EXPIRED"),
	);
}
