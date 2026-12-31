import {
	isDelegatedMcpToken,
	verifyDelegatedMcpToken,
	type DelegatedMcpClaims,
} from "@tedix/auth/delegated-mcp-token";
import { resolveLocalDemoUser } from "@tedix/auth/local-demo";
import {
	isLocalTediToken,
	verifyLocalTediToken,
} from "@tedix/auth/local-tedi-token";
import { verifyExchangedToken } from "@tedix/auth/token-exchange";
import { getTenantId } from "@tedix/auth/types";
import {
	type AuthPrincipal,
	internalPrincipal,
} from "@tedix/mcp-shared/auth/principal";
import { CAPABILITY_SCOPES } from "@tedix/mcp-shared/auth/scopes";
import { isServiceBinding } from "@tedix/worker-kit/request-auth";
import { authChallengeResponse } from "./auth-challenge";
import {
	type DescopeAuthOptions,
	type OAuthUserContext,
	validateDescopeToken,
} from "./auth-descope";
import {
	isExchangedToken,
	isTrustedBrowserBridge,
	parseBearerToken,
	readAuthHeader,
} from "./auth-token";

interface ServiceBindingContext {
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

interface DelegatedMcpContext {
	type: "delegated-mcp";
	claims: DelegatedMcpClaims;
}

type AuthContext =
	| OAuthUserContext
	| ServiceBindingContext
	| DelegatedMcpContext;

export async function validateAuth(
	request: Request,
	env: CloudflareEnv,
	options?: DescopeAuthOptions & { hostname?: string },
): Promise<AuthContext | Response | null> {
	const authHeader = readAuthHeader(request.headers);
	const token = parseBearerToken(authHeader);

	// Internal service-binding bypass. The service-binding boundary is the
	// trust anchor; PLATFORM_SERVICE_TOKEN remains accepted for Workers that
	// have the shared secret, but service-bound callers no longer need to carry
	// that secret just to probe or call another internal Worker.
	if (
		isServiceBinding(request.headers) &&
		!isTrustedBrowserBridge(request.headers)
	) {
		if (
			authHeader &&
			env.PLATFORM_SERVICE_TOKEN &&
			token !== env.PLATFORM_SERVICE_TOKEN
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
	if (!token) {
		const message = "Invalid Authorization header format";
		return authChallengeResponse(hostname, "invalid_request", message, message);
	}

	if (isExchangedToken(token)) {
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
	if (isLocalTediToken(token)) {
		try {
			if (!options?.expectedAudience) throw new Error("Missing MCP audience");
			const localTedi = await verifyLocalTediToken(env, token, {
				audience: options.expectedAudience,
				url: request.url,
			});
			return {
				type: "oauth",
				localTedi,
				payload: {
					iss: localTedi.issuer,
					sub: localTedi.tediId,
					aud: localTedi.audience,
					exp: localTedi.expiresAt,
				},
			};
		} catch {
			return Response.json(
				{ error: "invalid_local_tedi_token" },
				{ status: 401 },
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

	if (token.startsWith("eyJ")) {
		return validateDescopeToken(token, request, env, hostname, options);
	}
	if (token.startsWith("sk_")) {
		return authChallengeResponse(
			hostname,
			"invalid_token",
			"API keys (sk_*) are not accepted for MCP access. Use a Descope OAuth token instead.",
			"API keys not accepted, use OAuth token",
		);
	}
	return authChallengeResponse(hostname, "invalid_token", "Invalid token");
}
