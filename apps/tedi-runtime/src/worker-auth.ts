import { waitUntil } from "cloudflare:workers";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import { GatewayBrowserTokenError } from "@tedix/auth/gateway-browser-token-shared";
import { verifyGatewayBrowserToken } from "@tedix/auth/gateway-browser-token-verify";
import {
	decodeTokenUnsafe,
	isOAuthClientToken,
	isUserToken,
	validateToken,
} from "@tedix/auth/jwt";
import { callRpc } from "@tedix/api-client/internal";
import {
	extractJwtScopes,
	extractTediJwtClaims,
	getTenantId,
} from "@tedix/auth/types";
import {
	extractBearerToken,
	extractWebSocketBearerToken,
	isServiceBinding,
} from "@tedix/worker-kit/request-auth";
import {
	buildWwwAuthenticate,
	createMcpAuthMiddleware,
	type JwtScopeExtractor,
	type JwtTenantExtractor,
	type JwtValidator,
} from "@tedix/mcp-shared/auth";
import type { McpAuthContext } from "@tedix/mcp-shared/auth/types";
import { canManageDurableCode } from "./durable-codemode-auth";
import { createIsolateApiKeyValidator } from "./mcp-apikey";
import { type ResolvedTedi } from "./isolate-health";
import { embeddedApi } from "./embedded-api";

const GATEWAY_COOKIE_NAME = "tedix_gateway_token";

function unauthorized(hostname: string, message: string): Response {
	return new Response(JSON.stringify({ error: "Unauthorized", message }), {
		status: 401,
		headers: {
			"Content-Type": "application/json",
			"WWW-Authenticate": buildWwwAuthenticate(
				hostname,
				"invalid_token",
				message,
			),
		},
	});
}

/**
 * MCP auth — accepts Tedi V2 JWT, Descope user JWT, API key.
 * Uses the shared MCP auth middleware at the Agent-runtime edge.
 *
 * API-key auth: an org-scoped `sk_` key (via the `X-API-Key` header) whose
 * organization matches the tedi's organization authenticates here. The
 * `apiKeyValidator` below hashes + looks the key up in D1 `api_keys` and
 * enforces status/expiry/org-match/IP-allowlist — see `./mcp-apikey.ts`.
 */
export async function authenticateMcp(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<{ auth?: McpAuthContext; error: Response | null }> {
	// Service-binding trust bypass for internal aggregate MCP calls.
	// The platform aggregator (apps/mcp) calls upstream tedi MCPs via the
	// TEDI_SERVICE binding with X-Service-Binding: true. Those requests arrive
	// on the tedi InternalEntrypoint and skip auth on apps/tedi; we
	// must honor the same bypass here or the aggregator can't reach isolate
	// tedis under tedix-unified.
	if (isServiceBinding(request.headers)) {
		return { error: null };
	}

	const middleware = createMcpAuthMiddleware({
		descopeProjectId: env.DESCOPE_PROJECT_ID,
		descopeBaseUrl: (env as { DESCOPE_BASE_URL?: string }).DESCOPE_BASE_URL,
		// The shared middleware uses a loose JwtPayloadLike to avoid hard-coupling
		// to @tedix/auth's stricter JWTPayload (which requires iat/exp/iss/aud and
		// types the tenants claim differently). Cast through unknown so we can
		// reuse the @tedix/auth validators without restating their shape.
		// The wrapper adds the logs-only claims audit: this surface is measured
		// against the audience the middleware forwards, defaulting to the project.
		validateJwt: ((
			token: Parameters<JwtValidator>[0],
			options: Parameters<JwtValidator>[1],
		) =>
			validateToken(token, {
				...options,
				auditClaims: {
					surface: "tedi-runtime:mcp",
					expected:
						options.allowedAudiences && options.allowedAudiences.length > 0
							? options.allowedAudiences
							: [options.projectId],
				},
			})) as unknown as JwtValidator,
		extractScopes: extractJwtScopes as unknown as JwtScopeExtractor,
		extractTenantId: getTenantId as unknown as JwtTenantExtractor,
		allowTediJwt: true,
		// sk_* API keys (X-API-Key header). The middleware calls this validator
		// before the Bearer/JWT branch; it closes over the core query client, the
		// resolved tedi (for the org-match guard), and the inbound request (for
		// IP allowlist + usage telemetry). Returns a populated McpAuthContext on
		// success, null on any failure → the middleware emits a 401.
		apiKeyValidator: createIsolateApiKeyValidator(
			coreQueryDb(env),
			{ orgId: tedi.orgId },
			request,
			async (key) => {
				const api = env.API_SERVICE as Fetcher & {
					enqueueApiKeyUsage(key: {
						id: string;
						organizationId: string;
					}): Promise<void>;
				};
				await api.enqueueApiKeyUsage(key);
			},
			waitUntil,
		),
	});
	const result = await middleware(request);
	if (result instanceof Response) {
		// The shared middleware returns 401 without RFC 9728 challenge metadata.
		// Augment with WWW-Authenticate pointing at our well-known endpoint so
		// MCP clients can auto-discover the OAuth protected resource.
		if (result.status === 401 && !result.headers.has("WWW-Authenticate")) {
			const hostname = new URL(request.url).hostname;
			const headers = new Headers(result.headers);
			headers.set("WWW-Authenticate", buildWwwAuthenticate(hostname));
			return {
				error: new Response(result.body, { status: result.status, headers }),
			};
		}
		return { error: result };
	}

	// Org guard: when a Descope user JWT carries a tenant claim, it must match
	// the tedi's organization Descope tenant. `result.orgId` here is the
	// Descope tenant id from the JWT `tenants` claim (via getTenantId), NOT
	// our internal organizations.id UUID — so we compare against the joined
	// `organizationDescopeTenantId`.
	//
	// Only enforce when both sides are present:
	//  - Tedi V2 JWTs and gateway tokens don't carry tenants claims → orgId
	//    undefined → skip. (This is WHY the self-binding guard below is
	//    required: a tedi JWT is NOT self-bound by anything, and its missing
	//    tenant claim means it slips this org guard too.)
	//  - Internal tedis without a Descope org may have a null
	//    organizationDescopeTenantId → skip.
	if (
		result.authMethod === "jwt" &&
		result.orgId &&
		tedi.organizationDescopeTenantId &&
		result.orgId !== tedi.organizationDescopeTenantId
	) {
		const hostname = new URL(request.url).hostname;
		return { error: unauthorized(hostname, "Organization mismatch") };
	}

	// Self-binding guard: a token that IDENTIFIES tedi A must never authorize
	// action ON tedi B.
	//
	// The target tedi is resolved from the HOSTNAME alone (resolveTedi), never
	// from the caller — so without this check, presenting any valid tedi
	// access-key JWT to any tedi's public `/mcp` host yielded that tedi's ENTIRE
	// tool surface (cron add/remove/run, run_tedi_turn, workspace + artifact
	// writes, repo_commit, run_durable_code, workstation exec). And because tedi
	// JWTs carry no tenant claim, the org guard above short-circuits for them:
	// the hole was not even org-bounded — it was CROSS-ORG. A prior comment here
	// asserted "Tedi V2 identity is already self-bound"; nothing bound it.
	//
	// Deliberately narrow, so the legitimate peer flows are untouched:
	//  - meshInject (tedi→tedi messaging) is DO→DO over the TEDI_AGENT binding
	//    to /__internal/inject, same-org guarded — it never enters this path.
	//  - The apps/mcp aggregate arrives on the service-binding bypass above and
	//    never reaches the JWT branch.
	//  - An ASSIGNED peer MCP server authenticates with a Descope AIH
	//    client_credentials token (minted by apps/api mcpCredentials.resolve),
	//    which carries no `tediId` claim — so `result.tediId` is undefined and
	//    this guard correctly does not fire.
	if (
		result.authMethod === "jwt" &&
		result.tediId &&
		result.tediId !== tedi.id
	) {
		const hostname = new URL(request.url).hostname;
		console.warn(
			`[isolate-mcp-auth] cross-tedi access denied: caller tedi=${result.tediId} target tedi=${tedi.id}`,
		);
		return {
			error: unauthorized(
				hostname,
				"Cross-tedi runtime access is not permitted",
			),
		};
	}
	return { auth: result, error: null };
}

/**
 * ACP auth — validate during the HTTP→WS upgrade.
 *
 * Accepts:
 *   - Tedi V2 JWT (Authorization: Bearer / ?jwt=)
 *   - Descope user JWT
 *
 * A valid JWT is the gate; no device-signed connect frame is required. A
 * Descope token must carry this tedi's organization tenant, and a tedi token
 * must name this tedi.
 */
export async function authenticateAcpUpgrade(
	request: Request,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<
	| {
			ok: true;
			subject: string;
			actingUserId?: string;
			tediId?: string;
			orgId?: string;
			allowedOrigin?: string;
			canApproveTools: boolean;
	  }
	| { ok: false; response: Response }
> {
	const hostname = new URL(request.url).hostname;
	const token = extractAcpToken(request, tedi.slug);

	if (!token) {
		return { ok: false, response: unauthorized(hostname, "Missing token") };
	}

	if (env.SECRETS_MASTER_KEY) {
		try {
			const claims = await verifyGatewayBrowserToken(token, {
				expectedTediId: tedi.id,
				expectedTenantId: tedi.organizationDescopeTenantId,
				secret: env.SECRETS_MASTER_KEY,
			});
			// Provider widget credentials belong only to the per-operation checked
			// embedded capability surface, never a general runtime/ACP session.
			if (claims.providerInstallationId)
				return {
					ok: false,
					response: unauthorized(
						hostname,
						"Use the embedded widget capability endpoint",
					),
				};
			return {
				ok: true,
				subject: claims.sub,
				tediId: claims.tediId,
				orgId: claims.tenantId,
				allowedOrigin: claims.allowedOrigin,
				canApproveTools: false,
			};
		} catch (err) {
			if (!(err instanceof GatewayBrowserTokenError)) throw err;
		}
	}

	if (!env.DESCOPE_PROJECT_ID) {
		return {
			ok: false,
			response: unauthorized(hostname, "JWT validation unavailable"),
		};
	}

	try {
		const payload = await validateToken(token, {
			projectId: env.DESCOPE_PROJECT_ID,
			baseUrl: (env as { DESCOPE_BASE_URL?: string }).DESCOPE_BASE_URL,
			auditClaims: {
				surface: "tedi-runtime:gateway",
				expected: [env.DESCOPE_PROJECT_ID],
			},
		});
		const actor = extractTediJwtClaims(payload);
		// The target tedi comes from the public hostname, so the token must
		// belong to this tedi's organization, and a tedi token to this tedi.
		// Unlike authenticateMcp, a missing tenant on either side fails closed.
		const tenantId = getTenantId(payload);
		if (!tenantId || tenantId !== tedi.organizationDescopeTenantId) {
			return {
				ok: false,
				response: unauthorized(hostname, "Organization mismatch"),
			};
		}
		const raw = payload as Record<string, unknown>;
		if (raw.tediId !== undefined && raw.tediId !== tedi.id) {
			return {
				ok: false,
				response: unauthorized(
					hostname,
					"Cross-tedi runtime access is not permitted",
				),
			};
		}
		const subject = payload.sub ?? "anonymous";
		return {
			ok: true,
			subject,
			actingUserId:
				isUserToken(payload) &&
				!isOAuthClientToken(decodeTokenUnsafe(token) ?? payload)
					? payload.sub
					: undefined,
			tediId: actor.claims?.tediId,
			orgId: tenantId,
			canApproveTools:
				!actor.error &&
				canManageDurableCode({
					scopes: extractJwtScopes(payload),
					email: payload.email,
					tediId: actor.claims?.tediId,
					authMethod: "jwt",
				}),
		};
	} catch (err) {
		console.warn("[acp-auth] JWT validation failed", {
			message: err instanceof Error ? err.message : "Unknown error",
		});
		return { ok: false, response: unauthorized(hostname, "Invalid token") };
	}
}

export async function authenticateEmbeddedCapability(
	token: string,
	origin: string,
	env: Cloudflare.Env,
	tedi: ResolvedTedi,
): Promise<{
	// An embedded session always names its conversation: a token without a
	// session key is refused here, before any operation reads or writes.
	claims: Awaited<ReturnType<typeof verifyGatewayBrowserToken>> & {
		sessionKey: string;
	};
	origin: string;
}> {
	if (!origin || !token || !env.SECRETS_MASTER_KEY) {
		throw new Error("Unauthorized embedded capability");
	}
	try {
		const claims = await verifyGatewayBrowserToken(token, {
			expectedTediId: tedi.id,
			expectedTenantId: tedi.organizationDescopeTenantId,
			secret: env.SECRETS_MASTER_KEY,
		});
		const { sessionKey } = claims;
		if (
			!claims.allowedOrigin ||
			claims.allowedOrigin !== origin ||
			!sessionKey
		) {
			throw new Error("Forbidden embedded capability");
		}
		if (claims.providerInstallationId) {
			if (
				!claims.providerAppId ||
				!claims.hostOrganizationId ||
				!claims.hostUserId
			)
				throw new Error("Embedded host identity is incomplete");
			const access = await callRpc<{ allowed: boolean; reason: string }>(
				"tedis/authorizeEmbeddedWidgetAccess",
				{
					installationId: claims.providerInstallationId,
					providerAppId: claims.providerAppId,
					externalTenantId: claims.hostOrganizationId,
					allowedOrigin: origin,
					hostUserId: claims.hostUserId,
				},
				embeddedApi(env, tedi, claims, "apps:read"),
			);
			if (!access.allowed)
				throw new Error(`Embedded assistant access denied: ${access.reason}`);
		}
		return { claims: { ...claims, sessionKey }, origin };
	} catch (error) {
		if (!(error instanceof GatewayBrowserTokenError)) throw error;
		throw new Error("Unauthorized embedded capability");
	}
}

function gatewayCookieNameForTediSlug(slug: string | null | undefined): string {
	const normalized = (slug ?? "")
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return normalized
		? `${GATEWAY_COOKIE_NAME}_${normalized}`
		: GATEWAY_COOKIE_NAME;
}

function extractAcpToken(request: Request, slug: string): string | null {
	const bearer = extractBearerToken(request.headers.get("Authorization"));
	if (bearer) return bearer;

	const url = new URL(request.url);
	const queryToken =
		url.searchParams.get("jwt") ?? url.searchParams.get("token");
	if (queryToken) return queryToken;

	const wsToken = extractWebSocketBearerToken(
		request.headers.get("Sec-WebSocket-Protocol"),
	);
	if (wsToken) return wsToken;

	return readFirstCookie(request.headers.get("Cookie"), [
		gatewayCookieNameForTediSlug(slug),
		GATEWAY_COOKIE_NAME,
		"id_token",
		"gateway_token",
	]);
}

function readFirstCookie(
	cookieHeader: string | null,
	names: readonly string[],
): string | null {
	if (!cookieHeader) return null;
	const cookieMap = new Map<string, string>();
	for (const part of cookieHeader.split(";")) {
		const [rawName, ...rawValue] = part.trim().split("=");
		if (!rawName || rawValue.length === 0) continue;
		cookieMap.set(rawName, rawValue.join("="));
	}
	for (const name of names) {
		const value = cookieMap.get(name);
		if (!value) continue;
		try {
			return decodeURIComponent(value);
		} catch {
			return value;
		}
	}
	return null;
}
