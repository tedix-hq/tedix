/**
 * MCP Worker -- Auth helpers for the edge layer
 *
 * These are app-specific auth utilities used by the MCP Worker's
 * complex edge auth flow in index.ts. They wrap @tedix/auth JWT
 * validation and produce the OAuthUserContext used by this Worker.
 *
 * Generic/reusable auth middleware lives in @tedix/mcp-shared/auth.
 * This file contains only the app-specific wrappers that need access
 * to CloudflareEnv and WWW-Authenticate formatting.
 */

import {
	isDelegatedMcpToken,
	verifyDelegatedMcpToken,
	type DelegatedMcpClaims,
} from "@tedix/auth/delegated-mcp-token";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";
import { resolveLocalDemoUser } from "@tedix/auth/local-demo";
import {
	decodeTokenUnsafe,
	isTokenExpired,
	TokenValidationError,
	validateToken,
} from "@tedix/auth/jwt";
import {
	DESCOPE_MANAGEMENT_BASE_URL,
	extractJwtScopes,
	getTenantId,
	isPlatformAdmin,
	type JWTPayload,
} from "@tedix/auth/types";
import { buildWwwAuthenticate } from "@tedix/mcp-shared/auth";
import {
	type AuthPrincipal,
	internalPrincipal,
} from "@tedix/mcp-shared/auth/principal";
import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { createMcpLogger } from "./log";
import { upstreamUnavailableResponse } from "./upstream";
import {
	auditM2mTokenAudience,
	type M2mAudienceAudit,
	readAihClientCredentialsIssuer,
} from "./m2m-token-audience";
import { extractRequiredScopes } from "./mcp-tool-scopes";

// Stable dot-separated component identities for this Worker's auth subsystem.
// They are the field every auth dashboard filters on, so they never interpolate.
const authLog = createMcpLogger("mcp.auth.jwt");
const BROWSER_CAPABILITY_SCOPES = new Set<string>(CAPABILITY_SCOPES);

// These hints are untrusted. Log only fixed client labels, never raw headers.
function jwtFailureClient(headers: Headers): string {
	if (isTrustedBrowserBridge(headers)) return "browser-bridge";
	const component = headers.get("x-tedix-component");
	switch (component) {
		case "cli":
		case "supervisor":
		case "dispatcher":
		case "runner-heartbeat":
		case "runner-steps":
		case "runner-report":
		case "machine-tools":
		case "lane":
			return component;
	}
	if (component && /^hook:[a-z-]{1,60}$/.test(component)) return "cli-hook";
	const product = headers.get("user-agent")?.split(/[ /]/, 1)[0]?.toLowerCase();
	switch (product) {
		case "claude":
		case "claude-code":
		case "chatgpt":
		case "codex":
		case "cursor":
		case "opencode":
		case "bun":
			return product;
		default:
			return "unknown";
	}
}

function jwtFailureReason(error: unknown): string {
	if (!(error instanceof TokenValidationError)) return "unknown";
	if (error.code === "TOKEN_EXPIRED") return "expired";
	if (error.code === "SIGNATURE_INVALID") return "signature";
	if (error.code === "KEYS_UNAVAILABLE") return "keys_unavailable";
	const cause = error.cause;
	const claim =
		cause && typeof cause === "object" && "claim" in cause
			? cause.claim
			: undefined;
	if (claim === "aud" || /audience|"aud" claim/i.test(error.message))
		return "audience";
	if (claim === "iss" || /issuer|"iss" claim/i.test(error.message))
		return "issuer";
	if (cause instanceof Error && /^(JWTInvalid|JWSInvalid)$/.test(cause.name))
		return "malformed";
	return "unknown";
}

// =============================================================================
// TYPES
// =============================================================================

export interface OAuthUserContext {
	type: "oauth";
	/** Set only by verified credential-free loopback authentication, never headers. */
	localDemo?: true;
	userId?: string;
	organizationId?: string;
	email?: string;
	clientId?: string;
	scopes?: string[];
	payload: JWTPayload;
	/** Set for validated AIH client-credentials tokens with a resource to measure. */
	m2mAudience?: M2mAudienceAudit;
}

export interface ServiceBindingContext {
	type: "service-binding";
	userId?: string;
	organizationId?: string;
	scopes?: string[];
	principal?: AuthPrincipal;
	/**
	 * Tenant control-plane marker (kernel direct reads/writes). True only
	 * when the AUTHENTICATED service-binding caller sent X-Tedix-Kernel —
	 * external requests can never set it (public ingress strips the
	 * service-binding marker). Telemetry maps it to the
	 * `kernel` actor type; it does not change auth behavior.
	 */
	kernel?: boolean;
	approvedWorkResponderUserId?: string;
	approvedFactoryRequestId?: string;
	/** Initiating member of an approved Home write sent with the tenant credential. */
	approvedHomeUserId?: string;
}

export interface DelegatedMcpContext {
	type: "delegated-mcp";
	claims: DelegatedMcpClaims;
}

export type AuthContext =
	| OAuthUserContext
	| ServiceBindingContext
	| DelegatedMcpContext;

// =============================================================================
// HELPERS
// =============================================================================

export { buildWwwAuthenticate };

/**
 * Browser sessions may cross into the MCP edge only through a Worker service
 * binding. The marker alone is never trusted: public ingress strips the
 * service-binding marker, so isServiceBinding() is false for it.
 */
export function isTrustedBrowserBridge(headers: Headers): boolean {
	return (
		headers.get("X-Tedix-Browser-Bridge") === "true" &&
		isServiceBinding(headers)
	);
}

export function shouldEnforceTenantMatchForOAuth(
	headers: Pick<Headers, "get">,
	payload: { entityType?: unknown } | null,
): boolean {
	if (headers.get("x-tedix-auth-type") !== "oauth") return false;
	if (headers.get("x-tedix-auth-credential-mode") === "aih-m2m") {
		return false;
	}
	return payload?.entityType !== "tedi";
}

// =============================================================================
// VALIDATION
// =============================================================================

export async function validateAuth(
	request: Request,
	env: CloudflareEnv,
	options?: {
		hostname?: string;
		toolScopes?: Record<string, string[]>;
		expectedAudience?: string;
		mcpServerId?: string;
	},
): Promise<AuthContext | Response | null> {
	const authHeader =
		request.headers.get("Authorization") ??
		(request.headers.get("X-API-Key")
			? `Bearer ${request.headers.get("X-API-Key")}`
			: null);

	// Internal service-binding bypass. The service-binding boundary is the
	// trust anchor; PLATFORM_SERVICE_TOKEN remains accepted for Workers that
	// have the shared secret, but service-bound callers no longer need to carry
	// that secret just to probe or call another internal Worker.
	if (
		isServiceBinding(request.headers) &&
		!isTrustedBrowserBridge(request.headers)
	) {
		const match = authHeader?.match(/^Bearer\s+(.+)$/i);
		if (
			authHeader &&
			env.PLATFORM_SERVICE_TOKEN &&
			match?.[1] !== env.PLATFORM_SERVICE_TOKEN
		) {
			return new Response(
				JSON.stringify({
					error: "invalid_service_binding_token",
					message: "Invalid service binding token",
				}),
				{ status: 401, headers: { "Content-Type": "application/json" } },
			);
		}

		// Acting user (kernel direct reads): resolve the initiating human's
		// provider connection via userId without setting tediId (which would force
		// the tedi credential path). Falls back to X-Tedix-Tedi-Id for tedi callers.
		const actingUserId =
			request.headers.get("X-Tedix-Acting-User") ??
			request.headers.get("X-Tedix-Tedi-Id") ??
			undefined;
		// Kernel marker: honored only inside this authenticated
		// service-binding branch (security: public ingress strips the
		// service-binding marker, so isServiceBinding() is false for external
		// callers and the header is ignored). Carried as a separate flag — userId stays the
		// acting human and tediId stays absent (never conflated).
		const kernel =
			request.headers.get("X-Tedix-Kernel") === "true" || undefined;
		const delegatedScopes =
			request.headers
				.get("X-Tedix-Tedi-Scopes")
				?.split(/\s+/)
				.filter(Boolean) ?? [];
		const principal = internalPrincipal("service-binding", {
			subject: actingUserId,
			tediId: request.headers.get("X-Tedix-Tedi-Id") ?? undefined,
			orgId: request.headers.get("X-Tedix-Org-Id") ?? undefined,
			scopes: delegatedScopes,
		});
		return {
			type: "service-binding",
			userId: actingUserId,
			organizationId: request.headers.get("X-Tedix-Org-Id") ?? undefined,
			scopes: delegatedScopes,
			principal,
			kernel,
			approvedFactoryRequestId: kernel
				? (request.headers.get("X-Tedix-Approved-Factory-Request") ?? undefined)
				: undefined,
			approvedWorkResponderUserId: kernel
				? (request.headers.get("X-Tedix-Approved-Work-Responder") ?? undefined)
				: undefined,
			approvedHomeUserId: kernel
				? (request.headers.get("X-Tedix-Approved-Home-User") ?? undefined)
				: undefined,
		};
	}

	if (!authHeader) return null;

	const hostname = options?.hostname ?? "unknown";

	const match = authHeader.match(/^Bearer\s+(.+)$/i);
	if (!match?.[1]) {
		return new Response(
			JSON.stringify({
				error: "invalid_request",
				message: "Invalid Authorization header format",
			}),
			{
				status: 401,
				headers: {
					"Content-Type": "application/json",
					"WWW-Authenticate": buildWwwAuthenticate(
						hostname,
						"invalid_request",
						"Invalid Authorization header format",
					),
				},
			},
		);
	}

	const token = match[1];
	if (decodeTokenUnsafe(token)?.iss === "tedix:token-exchange") {
		try {
			if (!options?.expectedAudience) throw new Error("Missing MCP audience");
			const claims = await verifyExchangedToken(token, {
				secret: env.PLATFORM_SERVICE_TOKEN,
				audience: options.expectedAudience,
			});
			if (
				!claims.sub.startsWith("external-agent-session:") ||
				!claims.act.sub.startsWith("external-agent:") ||
				claims.act.act
			) {
				throw new Error("Invalid external-agent exchange subject");
			}
			return {
				type: "oauth",
				organizationId: claims.organizationId,
				scopes: claims.scopes,
				payload: {
					iss: "tedix:token-exchange",
					sub: claims.sub,
					aud: claims.audience,
					exp: claims.expiresAt,
				},
			};
		} catch {
			return new Response(
				JSON.stringify({ error: "invalid_external_agent_token" }),
				{
					status: 401,
					headers: { "Content-Type": "application/json" },
				},
			);
		}
	}
	if (isDelegatedMcpToken(token)) {
		try {
			if (!options?.expectedAudience) throw new Error("Missing MCP audience");
			return {
				type: "delegated-mcp",
				claims: await verifyDelegatedMcpToken(token, {
					secret: env.PLATFORM_SERVICE_TOKEN,
					audience: options.expectedAudience,
				}),
			};
		} catch {
			return new Response(
				JSON.stringify({ error: "invalid_delegated_mcp_token" }),
				{
					status: 401,
					headers: { "Content-Type": "application/json" },
				},
			);
		}
	}
	const localUser = resolveLocalDemoUser({
		environment: env.ENVIRONMENT,
		projectId: env.DESCOPE_PROJECT_ID,
		token,
		// External clients must use the actual loopback URL. Forwarded host
		// headers and the internal demo enable flag do not grant this identity.
		url: request.url,
	});
	if (localUser) {
		return {
			type: "oauth",
			localDemo: true,
			userId: localUser.sub,
			organizationId: getTenantId(localUser),
			email: localUser.email,
			payload: localUser,
			scopes: [...CAPABILITY_SCOPES],
		};
	}

	// Check if it looks like a JWT
	if (token.startsWith("eyJ")) {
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
			const m2mAudience: M2mAudienceAudit | undefined =
				aihIssuer && options?.expectedAudience
					? auditM2mTokenAudience(payload, options.expectedAudience)
					: undefined;

			let scopes = extractJwtScopes(payload);
			if (
				isTrustedBrowserBridge(request.headers) &&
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
				isTrustedBrowserBridge(request.headers) &&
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
				...(m2mAudience ? { m2mAudience } : {}),
			};
		} catch (error) {
			return jwtValidationFailureResponse(request, hostname, error, {
				requiredScopes,
			});
		}
	}

	// Reject sk_* API keys
	if (token.startsWith("sk_")) {
		return new Response(
			JSON.stringify({
				error: "invalid_token",
				message:
					"API keys (sk_*) are not accepted for MCP access. Use a Descope OAuth token instead.",
			}),
			{
				status: 401,
				headers: {
					"Content-Type": "application/json",
					"WWW-Authenticate": buildWwwAuthenticate(
						hostname,
						"invalid_token",
						"API keys not accepted, use OAuth token",
					),
				},
			},
		);
	}

	// Unknown format
	return new Response(
		JSON.stringify({ error: "invalid_token", message: "Invalid token" }),
		{
			status: 401,
			headers: {
				"Content-Type": "application/json",
				"WWW-Authenticate": buildWwwAuthenticate(hostname, "invalid_token"),
			},
		},
	);
}

/** Log a rejected identity-provider JWT and answer with its OAuth challenge. */
function jwtValidationFailureResponse(
	request: Request,
	hostname: string,
	error: unknown,
	context: {
		requiredScopes?: string[];
	},
): Response {
	const { requiredScopes } = context;
	const message =
		error instanceof Error ? error.message : "Token validation failed";
	const cliVersion = request.headers.get("x-tedix-cli-version");
	authLog.warn("JWT validation failed", {
		event: "jwt.validation_failed",
		outcome: "denied",
		reason: jwtFailureReason(error),
		client: jwtFailureClient(request.headers),
		...(cliVersion &&
		/^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\+[a-f0-9]{9,12})?$/.test(cliVersion)
			? { cliVersion }
			: {}),
		...(requiredScopes ? { requiredScopes } : {}),
	});

	// The token was never judged: answer retryable, not "sign in again".
	if (
		error instanceof TokenValidationError &&
		error.code === "KEYS_UNAVAILABLE"
	)
		return upstreamUnavailableResponse();

	const isScopeError =
		error instanceof TokenValidationError &&
		error.code === "CLAIM_VALIDATION_FAILED" &&
		message.toLowerCase().includes("scope");
	if (isScopeError && requiredScopes) {
		return new Response(
			JSON.stringify({
				error: "insufficient_scope",
				required_scopes: requiredScopes,
			}),
			{
				status: 403,
				headers: {
					"Content-Type": "application/json",
					// SEP-2350: machine-readable scope challenge, not just prose.
					"WWW-Authenticate": buildWwwAuthenticate(
						hostname,
						"insufficient_scope",
						`Missing required scopes: ${requiredScopes.join(" ")}`,
						requiredScopes,
					),
				},
			},
		);
	}

	return new Response(JSON.stringify({ error: "invalid_token", message }), {
		status: 401,
		headers: {
			"Content-Type": "application/json",
			...(error instanceof TokenValidationError &&
			error.code === "TOKEN_EXPIRED"
				? { "X-Tedix-Auth-Reason": "token_expired" }
				: {}),
			"WWW-Authenticate": buildWwwAuthenticate(
				hostname,
				"invalid_token",
				message,
			),
		},
	});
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
	const authHeader =
		request.headers.get("Authorization") ??
		(request.headers.get("X-API-Key")
			? `Bearer ${request.headers.get("X-API-Key")}`
			: null);
	const token = authHeader?.match(/^Bearer\s+(.+)$/i)?.[1];
	// Exchanged and delegated tokens have their own verifiers and responses.
	if (
		!token?.startsWith("eyJ") ||
		isDelegatedMcpToken(token) ||
		decodeTokenUnsafe(token)?.iss === "tedix:token-exchange" ||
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
		{},
	);
}

/** Keep the selected bearer without forwarding a redundant bootstrap secret. */
export function stripRedundantApiKeyHeader(request: Request): Request {
	if (
		!request.headers.has("Authorization") ||
		!request.headers.has("X-API-Key")
	)
		return request;
	const headers = new Headers(request.headers);
	headers.delete("X-API-Key");
	return new Request(request, { headers, signal: request.signal });
}
