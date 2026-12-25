import { checkUserTenantMembership } from "@tedix/auth/descope";
import { decodeTokenUnsafe, validateToken } from "@tedix/auth/jwt";
import { isPlatformPrincipal, type JWTPayload } from "@tedix/auth/types";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	extractBearerToken,
	readCmsSiteHeader,
	secureEqual,
} from "@tedix/worker-kit/request-auth";
import type { CmsExternalAgent } from "./agent/cms-external-agent-auth";
import { isCmsHumanOAuthSubject } from "./agent/cms-human-auth";
import type { AppEnv } from "./types";

/**
 * 5-min in-memory cache of (descopeUserId, tenantId) → bool. Per-isolate
 * so it warms quickly under load without needing external state. Tenant
 * memberships rarely change; staleness for ≤5min is acceptable.
 */
const TENANT_MEMBERSHIP_CACHE = new Map<
	string,
	{ result: boolean; expiresAt: number }
>();
const TENANT_MEMBERSHIP_TTL_MS = 5 * 60 * 1000;
const TENANT_MEMBERSHIP_CACHE_MAX = 1000;

export type AuthenticatedRequest = {
	authenticated: true;
	authType: "user" | "service-token" | "external-agent";
	orgSlug?: string;
	forwardedAuth?: string;
	user?: JWTPayload;
	externalAgent?: CmsExternalAgent;
	platformAdmin: boolean;
	cmsMaintenance: boolean;
};

type AuthenticationResult =
	| AuthenticatedRequest
	| { authenticated: false; error?: string; status?: 401 | 403 };

function sanitizeOrgSlug(candidate: string | undefined): string | undefined {
	if (!candidate) return undefined;
	if (/^\{\{.*\}\}$/.test(candidate)) return undefined;
	return candidate;
}

function getRequestedOrgSlug(request: Request): string | undefined {
	const url = new URL(request.url);
	const headerSite = readCmsSiteHeader(request.headers);
	const queryOrg = url.searchParams.get("org") ?? undefined;
	return sanitizeOrgSlug(headerSite ?? queryOrg);
}

function isJwtLike(token: string | undefined): token is string {
	if (!token) return false;
	const parts = token.split(".");
	return parts.length === 3 && parts.every((p) => /^[A-Za-z0-9_-]+$/.test(p));
}

function getDescopeUserId(payload: JWTPayload): string | undefined {
	return typeof payload.descopeUserId === "string"
		? payload.descopeUserId
		: payload.sub;
}

function getJwtScopes(payload: JWTPayload): string[] {
	const raw = payload.scope ?? payload.scopes ?? payload.scp;
	if (typeof raw === "string") return raw.split(/\s+/).filter(Boolean);
	if (Array.isArray(raw))
		return raw.filter((item): item is string => typeof item === "string");
	return [];
}

function isPlatformJwtPrincipal(payload: JWTPayload): boolean {
	const scopes = getJwtScopes(payload);
	return isPlatformPrincipal({
		user: payload,
		apiKey: { scopes },
		serviceAccount: { scope: scopes.join(" ") },
	});
}

export function getForwardedHumanJwt(
	auth: AuthenticatedRequest,
): string | undefined {
	if (!isJwtLike(auth.forwardedAuth)) return undefined;
	if (!isCmsHumanOAuthSubject(auth.user)) return undefined;
	return auth.forwardedAuth;
}

async function isUserMemberOfTenant(
	env: AppEnv["Bindings"],
	descopeUserId: string,
	tenantId: string,
): Promise<boolean> {
	const cacheKey = `${descopeUserId}:${tenantId}`;
	const now = Date.now();
	const cached = TENANT_MEMBERSHIP_CACHE.get(cacheKey);
	if (cached && cached.expiresAt > now) return cached.result;

	// `null` means membership couldn't be determined (missing key / API
	// failure) — fail closed and don't cache, so the next request retries.
	const result = await checkUserTenantMembership(env, descopeUserId, tenantId);
	if (result === null) return false;

	// Bound the cache; drop oldest on overflow.
	if (TENANT_MEMBERSHIP_CACHE.size >= TENANT_MEMBERSHIP_CACHE_MAX) {
		const firstKey = TENANT_MEMBERSHIP_CACHE.keys().next().value;
		if (firstKey !== undefined) TENANT_MEMBERSHIP_CACHE.delete(firstKey);
	}
	TENANT_MEMBERSHIP_CACHE.set(cacheKey, {
		result,
		expiresAt: now + TENANT_MEMBERSHIP_TTL_MS,
	});
	return result;
}

async function isPayloadAuthorizedForOrg(
	payload: JWTPayload,
	orgSlug: string,
	env: AppEnv["Bindings"],
): Promise<boolean> {
	if (isPlatformJwtPrincipal(payload)) return true;

	const expectedTenantId = `org_${orgSlug}`;
	const descopeUserId = getDescopeUserId(payload);
	if (!descopeUserId) return false;
	return isUserMemberOfTenant(env, descopeUserId, expectedTenantId);
}

/**
 * Resolve the target org slug for this request and authorize the caller for it.
 *
 * Routing precedence: X-Tedix-Cms-Site header → legacy
 * X-Tedix-Connection-Label header → ?org= query param.
 * The site is just a routing hint — authorization is enforced at runtime
 * against the caller's Descope tenant memberships, which scales to N
 * tenants without any per-tenant Descope Console configuration.
 *
 * Authorization order (first match wins):
 *   1. Platform principal — shared @tedix/auth platform-admin semantics.
 *   2. JWT `tenants` claim lists org_<slug> — standard Descope user
 *      and access-key tokens (dashboard sessions, tedi M2M JWTs).
 *   3. Server-side Descope user-load lookup — for AIH user JWTs
 *      (OAuth consent flow) which don't carry the `tenants` claim.
 *      5min in-memory cache, bounded at 1000 entries. Fails closed.
 *
 * This deliberately does not use per-tenant cms:<slug> scopes. Such
 * scopes would require a manual AIH policy in the Descope Console
 * for every onboarded customer — the policy registry isn't API-
 * manageable, so per-tenant scopes don't scale. Runtime tenant
 * authorization scales to N customers with zero Console clicks.
 *
 * Defensive: reject unresolved Descope template placeholders ({{…}})
 * on either path.
 */
async function resolveAuthorizedOrg(
	request: Request,
	payload: JWTPayload,
	env: AppEnv["Bindings"],
): Promise<{ orgSlug?: string; error?: string }> {
	const candidate = getRequestedOrgSlug(request);
	if (!candidate) return {};
	if (await isPayloadAuthorizedForOrg(payload, candidate, env)) {
		return { orgSlug: candidate };
	}
	return { error: `Organization access denied for org "${candidate}"` };
}

async function validateForwardedUser(
	forwardedAuth: string | undefined,
	env: AppEnv["Bindings"],
): Promise<JWTPayload | undefined> {
	if (!isJwtLike(forwardedAuth)) return undefined;
	try {
		return await validateToken(forwardedAuth, {
			projectId: env.DESCOPE_PROJECT_ID,
			baseUrl: env.DESCOPE_BASE_URL,
			allowTediJwt: true,
			auditClaims: {
				surface: "cms:worker.forwarded",
				expected: [env.DESCOPE_PROJECT_ID],
			},
		});
	} catch {
		return undefined;
	}
}

export async function isAuthAuthorizedForOrg(
	auth: AuthenticatedRequest,
	orgSlug: string,
	env: AppEnv["Bindings"],
): Promise<boolean> {
	if (auth.platformAdmin) return true;
	if (auth.authType === "service-token" && auth.orgSlug === orgSlug)
		return true;
	if (!auth.user) return false;
	return isPayloadAuthorizedForOrg(auth.user, orgSlug, env);
}

export async function authenticateRequest(
	request: Request,
	env: AppEnv["Bindings"],
): Promise<AuthenticationResult> {
	const token = extractBearerToken(request.headers.get("Authorization"));

	// Internal service binding auth — MCP Worker passes platform token
	if (
		token &&
		env.PLATFORM_SERVICE_TOKEN &&
		(await secureEqual(token, env.PLATFORM_SERVICE_TOKEN))
	) {
		const forwardedAuth =
			request.headers
				.get("X-Forwarded-Authorization")
				?.replace(/^Bearer\s+/i, "") ?? undefined;
		const forwardedClaims = forwardedAuth && decodeTokenUnsafe(forwardedAuth);
		if (
			request.headers.get("X-Tedix-Actor-Type") === "external_agent" ||
			(forwardedClaims && forwardedClaims.iss === "tedix:token-exchange")
		) {
			const orgSlug = getRequestedOrgSlug(request);
			const { resolveCmsExternalAgent } =
				await import("./agent/cms-external-agent-auth");
			const externalAgent =
				orgSlug &&
				forwardedAuth &&
				forwardedClaims &&
				request.method === "POST" &&
				new URL(request.url).pathname === "/mcp" &&
				typeof forwardedClaims.aud === "string" &&
				(await resolveCmsExternalAgent(request.headers, forwardedAuth, {
					apiService: env.API_SERVICE,
					secret: env.PLATFORM_SERVICE_TOKEN,
					audience: forwardedClaims.aud,
				}));
			if (!externalAgent)
				return { authenticated: false, error: "Invalid CMS agent credential" };
			return {
				authenticated: true,
				authType: "external-agent",
				orgSlug,
				externalAgent,
				platformAdmin: false,
				cmsMaintenance: false,
			};
		}
		// The gateway resolved the connection label for this internal hop. The
		// human bearer may omit memberships reachable through that connection.
		const forwardedUser = await validateForwardedUser(forwardedAuth, env);
		// The MCP edge resolves tedi scopes from its current capability profile.
		// Honor that delegation only on the authenticated service-token path,
		// with the matching tedi audit actor; public caller headers grant nothing.
		const tediId = request.headers.get("X-Tedix-Tedi-Id");
		const tediPlatformAdmin = Boolean(
			tediId &&
			request.headers.get("X-Tedix-Actor-Type") === "tedi" &&
			request.headers.get("X-Tedix-Actor-Id") === tediId &&
			isPlatformPrincipal({
				tediScopes: (request.headers.get("X-Tedix-Tedi-Scopes") ?? "")
					.split(/\s+/)
					.filter(Boolean),
			}),
		);
		return {
			authenticated: true,
			authType: "service-token",
			orgSlug: getRequestedOrgSlug(request),
			forwardedAuth,
			user: forwardedUser,
			platformAdmin:
				tediPlatformAdmin ||
				Boolean(forwardedUser && isPlatformJwtPrincipal(forwardedUser)),
			cmsMaintenance:
				request.headers.get("X-Tedix-Cms-Maintenance-Authorized") === "true" ||
				Boolean(
					forwardedUser &&
					(getJwtScopes(forwardedUser).includes("mcp:content.admin") ||
						(getJwtScopes(forwardedUser).includes("mcp:content.write") &&
							getJwtScopes(forwardedUser).includes("mcp:settings.admin"))),
				),
		};
	}

	if (!token) {
		return { authenticated: false, error: "Missing authorization" };
	}

	try {
		const payload = await validateToken(token, {
			projectId: env.DESCOPE_PROJECT_ID,
			baseUrl: env.DESCOPE_BASE_URL,
			auditClaims: {
				surface: "cms:worker.user",
				expected: [env.DESCOPE_PROJECT_ID],
			},
		});

		if (!payload.sub) {
			return { authenticated: false, error: "JWT missing subject" };
		}

		const resolved = await resolveAuthorizedOrg(request, payload, env);
		if (resolved.error) {
			return { authenticated: false, error: resolved.error, status: 403 };
		}
		// Direct user auth — the token itself is the user's JWT
		return {
			authenticated: true,
			authType: "user",
			orgSlug: resolved.orgSlug,
			forwardedAuth: token,
			user: payload,
			platformAdmin: isPlatformJwtPrincipal(payload),
			cmsMaintenance:
				getJwtScopes(payload).includes("mcp:content.admin") ||
				(getJwtScopes(payload).includes("mcp:content.write") &&
					getJwtScopes(payload).includes("mcp:settings.admin")),
		};
	} catch (err) {
		console.warn({
			event: "cms.jwt_validation_failed",
			exception: exceptionTopology(err),
		});
		return { authenticated: false, error: "Invalid token" };
	}
}

export function isInternalDeploymentRequestAuthorized(
	auth: AuthenticationResult,
	slug: string,
): auth is AuthenticatedRequest & { authType: "service-token" } {
	return (
		auth.authenticated &&
		auth.authType === "service-token" &&
		auth.orgSlug === slug
	);
}
