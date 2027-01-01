import { withTransientD1ReadRetry } from "@tedix/db/utils/d1-retry";
import { ORPCError } from "@orpc/server";
import { isM2MToken, validateToken } from "@tedix/auth/jwt";
import { validateUserSession } from "@tedix/auth/user-session";
import {
	LOCAL_DEMO_ORGANIZATION_ID,
	LOCAL_DEMO_USER_ID,
	resolveLocalDemoUser,
} from "@tedix/auth/local-demo";
import {
	descopeServiceIdentity,
	descopeTenantIdentity,
} from "@tedix/auth/external-identity";
import { extractTediRuntimeApiScopes } from "@tedix/auth/tedi-identity";
import {
	extractTediJwtClaims,
	getTenantId,
	getTenantRoles,
	resolveTenantOverride,
} from "@tedix/auth/types";
import { extractTokenFromCookie } from "@tedix/auth/utils";
import {
	getApiKeyByHash,
	getApiKeyByPreviousHash,
} from "@tedix/db/queries/api-keys/reads";
import { enqueueApiKeyUsage } from "../services/request-write-queue";
import { hashApiKey, matchesIpOrCidr } from "@tedix/db/schema/api-keys";
import { getMemberByUserId } from "@tedix/db/queries/member-reads";
import { getPersonalOrganization } from "@tedix/db/queries/organizations/records";
import {
	resolvePrincipalIdentity,
	resolveUserTenantIdentityContext,
} from "@tedix/db/queries/principal-identities";
import {
	IDENTITY_READ_BUDGET,
	recallIdentity,
	rememberIdentity,
} from "./primary-user-identity";
import { extractBearerToken } from "@tedix/worker-kit/request-auth";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { agentReviewProjectId } from "../services/agent-review-config";
import type { BaseContext } from "./context";
import {
	descopeUserIdentityForContext,
	resolveCanonicalUserId,
	resolveOrganizationForIdentityToken,
} from "./descope-identity-resolution";
import {
	readMemberOverrides,
	resolveTedixRbacRoleFromDescopeRoles,
} from "./descope-rbac-role";
import { createError, ErrorCodes } from "./orpc";
import { bindForwardedOwnerHostSession } from "./owner-host-session-binding";

// Fixed reasons from the strategy that rejected the request. Provider errors
// and unexpected failures are classified separately by the caller.
export class AuthStrategyRejection extends Error {
	constructor(
		readonly reason:
			| "missing_credential"
			| "wrong_token_type"
			| "tenant_mismatch"
			| "tenant_missing"
			| "tedi_mismatch"
			| "key_unknown"
			| "key_withdrawn"
			| "key_inactive"
			| "key_expired",
		message: string,
	) {
		super(message);
	}
}

/**
 * Strategy 1: User JWT Authentication
 * Validates Descope JWT (has user identity claims) and maps tenant ID to D1 organization ID.
 */
export async function authenticateUserJwt(
	context: BaseContext,
	tokenOverride?: string,
): Promise<void> {
	const { OIDC_SESSION_COOKIE } = await import("@tedix/auth/oidc-cookies");
	const { resolveProductSession } =
		await import("@tedix/auth/product-session-cookies");
	const oidcCredential = resolveProductSession(
		context.headers.get("Cookie"),
		OIDC_SESSION_COOKIE,
	);
	if (oidcCredential && !tokenOverride) {
		const { resolveOidcUser } = await import("../oidc-login");
		const result = await resolveOidcUser(context, oidcCredential);
		context.user = {
			sub: result.member.userId,
			email: result.member.email,
			name: result.member.name ?? undefined,
			iss: result.config.issuer,
			exp: result.session.expiresAt,
			dct: result.session.organizationId,
			roles: [],
			permissions: [],
		};
		context.authType = "user";
		context.userId = result.member.userId;
		context.organizationId = result.session.organizationId;
		context.userRole = result.member.role;
		context.organizationMembership = {
			organizationId: result.session.organizationId,
			subject: result.member.userId,
			id: result.member.id,
			userId: result.member.userId,
			descopeUserId: result.member.descopeUserId ?? undefined,
			kind: result.member.kind ?? undefined,
			customPermissions: result.member.permissions,
			status: "active",
			role: result.member.role,
		};
		context.userPermissionOverrides = readMemberOverrides({
			customPermissions: result.member.permissions,
		});
		context.oidcScopes = result.scopes;
		return;
	}
	const token =
		tokenOverride ||
		extractBearerToken(context.headers.get("Authorization")) ||
		extractTokenFromCookie(context.headers.get("Cookie"), "DS");

	if (!token) {
		throw new AuthStrategyRejection(
			"missing_credential",
			"Missing authorization token",
		);
	}

	const jwtStartedAt = performance.now();
	const localDemoUser = resolveLocalDemoUser({
		environment: context.env.ENVIRONMENT,
		projectId: context.env.DESCOPE_PROJECT_ID,
		token,
		url: context.url,
		hostname: context.headers.get("Host")?.replace(/:\d+$/, ""),
		sendingOff:
			(context.env as CloudflareEnv & { TEDIX_DEMO_SENDING_OFF?: string })
				.TEDIX_DEMO_SENDING_OFF === "true",
		enabled:
			(context.env as CloudflareEnv & { TEDIX_LOCAL_DEMO_ENABLED?: string })
				.TEDIX_LOCAL_DEMO_ENABLED === "true",
	});
	const payload =
		localDemoUser ??
		(await validateUserSession(token, context.env, "api:rpc.user"));
	const demoTeammate =
		localDemoUser !== null && payload.sub !== LOCAL_DEMO_USER_ID;
	(context.serverTiming ??= []).push(
		`auth-jwt;dur=${(performance.now() - jwtStartedAt).toFixed(1)}`,
	);

	context.user = payload;
	context.authType = "user";

	// Read-only context enrichment: map Descope tenant claim -> D1 org/member context.
	// Provisioning side effects (user/org/member upserts) must happen in explicit
	// bootstrap flows like organizations.getMyOrganization, not in auth middleware.
	const requestedTenantId = context.headers.get("X-Tedix-Tenant-Id");
	const { tenantId, isCrossTenantOverride } = resolveTenantOverride(
		payload,
		requestedTenantId,
	);
	// A cross-tenant override addresses a tenant whose roles/permissions this
	// token does NOT carry. Record it so `assertUserPermissions` refuses to trust
	// the token's own claims here and authorizes only against the resolved-org
	// membership role (set below, and only when a real membership exists).
	context.crossTenantOverrideActive = isCrossTenantOverride;
	if (tenantId && payload.sub) {
		try {
			const identityStartedAt = performance.now();
			const identityInput = {
				organizationIdentity: descopeTenantIdentity(payload, tenantId),
				userIdentity: descopeUserIdentityForContext(context, payload),
				reviewProjectId: agentReviewProjectId(context.env),
			};
			let servedLastIdentity = false;
			const identity = await withTransientD1ReadRetry(
				"auth.user_tenant_context",
				() => resolveUserTenantIdentityContext(context.db, identityInput),
				{
					...IDENTITY_READ_BUDGET,
					onTimeout: demoTeammate
						? undefined
						: () => {
								const last = recallIdentity(identityInput);
								servedLastIdentity = last !== undefined;
								return last;
							},
				},
			);
			context.identityIsRemembered = servedLastIdentity;
			if (servedLastIdentity)
				(context.serverTiming ??= []).push(
					'auth-identity-source;desc="last-known"',
				);
			else rememberIdentity(identityInput, identity);
			(context.serverTiming ??= []).push(
				`auth-identity;dur=${(performance.now() - identityStartedAt).toFixed(1)}`,
			);
			context.userId = identity?.canonicalUserId ?? undefined;
			context.agentReviewProject = identity?.reviewProject;
			if (
				demoTeammate &&
				(identity?.organizationId !== LOCAL_DEMO_ORGANIZATION_ID ||
					!identity.memberIsActive ||
					!identity.memberRole)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Organization membership is not active",
				);
			}
			if (identity) {
				// Preserve the missing-membership bootstrap, but never restore a
				// deactivated member's authority from a still-valid session JWT.
				if (identity.memberIsActive === false) {
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Organization membership is not active",
					);
				}
				// Fail closed on a cross-tenant override to an org the caller is not
				// a member of: never grant org context off a bare tenant id (an
				// identifier, not a credential). Same-tenant resolution still grants
				// context and falls back to token roles below.
				if (isCrossTenantOverride && !identity.memberRole) {
					console.warn(
						`[Auth] Rejected cross-tenant override to org ${identity.organizationId}: user ${payload.sub} is not a member.`,
					);
				} else {
					context.organizationId = identity.organizationId;
					if (identity.memberIsActive && identity.memberRole) {
						context.organizationMembership = {
							organizationId: identity.organizationId,
							subject: payload.sub,
							status: "active",
							role: identity.memberRole,
							id: identity.memberId ?? undefined,
							userId: identity.memberUserId,
							descopeUserId: identity.memberDescopeUserId ?? undefined,
							kind: identity.memberKind ?? undefined,
							customPermissions: identity.memberPermissionOverrides,
						};
					}
					context.userMembershipKind = identity.memberIsActive
						? (identity.memberKind ?? undefined)
						: undefined;
					if (identity.memberRole) {
						context.userRole = identity.memberRole;
					}
					context.userPermissionOverrides = readMemberOverrides({
						customPermissions: identity.memberPermissionOverrides,
					});
				}
			}
		} catch (error) {
			if (error instanceof ORPCError && error.code === ErrorCodes.FORBIDDEN) {
				throw error;
			}
			console.error("[Auth] Failed to resolve org context from tenant claim", {
				exception: safeExceptionTopology(error),
			});
			// A transient identity-store failure must not silently downgrade a
			// tenant-selected user into an unscoped principal. That turns an
			// infrastructure fault into misleading FORBIDDEN responses across the
			// whole OS. Surface a retryable 503 and preserve the tenant boundary.
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"Organization identity is temporarily unavailable",
				error,
			);
		}
	} else if (payload.sub) {
		context.userId = await resolveCanonicalUserId(context, payload);
		// No tenant claim (new user before Descope tenant assignment).
		// Fall back to D1 membership — use personal org if it exists.
		try {
			const personalOrg = await getPersonalOrganization(
				context.db,
				payload.sub,
			);
			if (personalOrg) {
				context.organizationId = personalOrg.id;
				const member = await getMemberByUserId(
					context.db,
					personalOrg.id,
					payload.sub,
				);
				if (member && member.status !== "active") {
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Organization membership is not active",
					);
				}
				if (member) {
					context.organizationMembership = {
						...member,
						subject: payload.sub,
					};
				}
				if (member?.role) {
					context.userRole = member.role;
				}
				context.userPermissionOverrides = readMemberOverrides(member);
			}
		} catch (error) {
			if (error instanceof ORPCError && error.code === ErrorCodes.FORBIDDEN) {
				throw error;
			}
			console.warn("[Auth] Failed to resolve org context from D1 membership", {
				exception: safeExceptionTopology(error),
			});
		}
	}

	// Descope tenant-scoped roles apply ONLY to the token's own tenant (`dct`),
	// so never let them stand in for a role in a cross-tenant override target.
	if (!context.userRole && !isCrossTenantOverride) {
		const roles = getTenantRoles(payload);
		const userRole = resolveTedixRbacRoleFromDescopeRoles(roles);
		if (userRole) {
			context.userRole = userRole;
		}
	}
	if (!localDemoUser) {
		const { applyLivePlatformAdminRole } =
			await import("../lib/live-platform-role");
		await applyLivePlatformAdminRole(context);
	}
	// On a local install the owner's own Mac runs tasks through harnesses such
	// as Claude Code. With no MCP edge in that path, the owner names one of its
	// own owner-host Agent-Sessions directly, under the same checks the edge uses.
	if (localDemoUser?.sub === LOCAL_DEMO_USER_ID && context.organizationId)
		await bindForwardedOwnerHostSession(
			context,
			context.organizationId,
			context.organizationMembership,
		);
}

/**
 * Strategy 2: M2M JWT Authentication
 * Validates service account tokens (Descope access keys / client_credentials)
 */
export async function authenticateM2MJwt(context: BaseContext): Promise<void> {
	const token = extractBearerToken(context.headers.get("Authorization"));

	if (!token) {
		throw new AuthStrategyRejection("missing_credential", "Missing M2M token");
	}

	const payload = await validateToken(token, {
		projectId: context.env.DESCOPE_PROJECT_ID,
		baseUrl: context.env.DESCOPE_BASE_URL,
		auditClaims: {
			surface: "api:rpc.m2m",
			expected: [context.env.DESCOPE_PROJECT_ID],
		},
	});

	// Verify this is an M2M token (not user)
	if (!isM2MToken(payload)) {
		throw new AuthStrategyRejection(
			"wrong_token_type",
			"Token is not an M2M token",
		);
	}

	// Store service account info in context
	context.serviceAccount = {
		clientId: payload.client_id as string,
		scope: typeof payload.scope === "string" ? payload.scope : undefined,
	};
	context.authType = "m2m";

	// Extract organization (tenant) ID from Descope tenants claim. An M2M access
	// key is scoped to its own tenant (`dct`) and carries no other tenant's
	// claims, so an `X-Tedix-Tenant-Id` pointing elsewhere can never be
	// authorized — reject it rather than silently addressing a foreign org.
	const requestedTenantId = context.headers.get("X-Tedix-Tenant-Id");
	const { tenantId, isCrossTenantOverride } = resolveTenantOverride(
		payload,
		requestedTenantId,
	);
	if (isCrossTenantOverride) {
		console.error(
			`[Auth] M2M token for tenant ${getTenantId(payload) ?? "?"} attempted cross-tenant override to ${requestedTenantId}. Client: ${context.serviceAccount.clientId} - Request denied`,
		);
		throw new AuthStrategyRejection(
			"tenant_mismatch",
			"M2M token is not authorized for the requested tenant. Use a token scoped to that org.",
		);
	}

	// Require organization context in M2M tokens (org-scoped clients)
	if (!tenantId) {
		console.error(
			`[Auth] M2M token missing organization context. Client: ${context.serviceAccount.clientId} - Request denied`,
		);
		throw new AuthStrategyRejection(
			"tenant_missing",
			"M2M token missing organization context. Use an org-scoped M2M token with tenants claim.",
		);
	}

	// Resolve organization from D1 using Descope tenant ID
	const org = await resolveOrganizationForIdentityToken(
		context,
		payload,
		tenantId,
	);

	if (!org) {
		console.error(
			`[Auth] M2M token references non-existent organization: ${tenantId}. Client: ${context.serviceAccount.clientId}`,
		);
		throw new Error(
			`Organization not found: ${tenantId}. Verify M2M token configuration.`,
		);
	}

	// Set organization context
	context.organizationId = org.id;
	const serviceMapping = await resolvePrincipalIdentity(
		context.db,
		descopeServiceIdentity(payload),
		{ principalType: "service", organizationId: org.id },
	);
	if (serviceMapping) {
		context.serviceAccount.canonicalPrincipalId = serviceMapping.principalId;
	}

	console.log(
		`[Auth] M2M authentication successful - Client: ${context.serviceAccount.clientId}, Organization: ${org.name} (${org.id})`,
	);
}

/**
 * Strategy 3: Tedi V2 JWT Authentication
 * Validates Descope JWT from tedi containers with first-class tedi claims
 * (tediId, descopeUserId, entityType: "tedi").
 *
 * This allows tedi containers to call any withAuth-protected endpoint
 * (e.g. memoryGraph, rationaleRecords) using their Descope access key JWT.
 */
export async function authenticateTediJwt(context: BaseContext): Promise<void> {
	const token = extractBearerToken(context.headers.get("Authorization"));

	if (!token) {
		throw new AuthStrategyRejection("missing_credential", "Missing tedi token");
	}

	const payload = await validateToken(token, {
		projectId: context.env.DESCOPE_PROJECT_ID,
		baseUrl: context.env.DESCOPE_BASE_URL,
		allowTediJwt: true,
		auditClaims: {
			surface: "api:rpc.tedi",
			expected: [context.env.DESCOPE_PROJECT_ID],
		},
	});

	const { claims, error: claimError } = extractTediJwtClaims(payload);
	if (!claims) {
		throw new AuthStrategyRejection(
			"wrong_token_type",
			claimError ?? "Not a tedi JWT",
		);
	}

	context.authType = "tedi";
	context.tediId = claims.tediId;
	context.descopeUserId = claims.descopeUserId;
	context.tediScopes = extractTediRuntimeApiScopes(payload);

	// Cross-tedi guard: ensure X-Tedix-Tedi-Id header matches JWT claim
	const tediIdHeader =
		context.headers.get("X-Tedix-Tedi-Id") ??
		context.headers.get("x-tedix-tedi-id");
	if (tediIdHeader && tediIdHeader !== claims.tediId) {
		throw new AuthStrategyRejection(
			"tedi_mismatch",
			"X-Tedix-Tedi-Id header does not match JWT tediId claim",
		);
	}

	// Resolve organization from tenant claim
	const tenantId = getTenantId(payload);
	if (tenantId && !context.organizationId) {
		try {
			const org = await resolveOrganizationForIdentityToken(
				context,
				payload,
				tenantId,
			);
			if (org) {
				context.organizationId = org.id;
			}
		} catch (error) {
			console.warn("[Auth] Tedi JWT: failed to resolve org from tenant claim", {
				exception: safeExceptionTopology(error),
			});
		}
	}
}

/**
 * Strategy 4: API Key Authentication
 * Validates API key from X-API-Key header
 */
export async function authenticateApiKey(context: BaseContext): Promise<void> {
	let apiKeyHeader =
		context.headers.get("X-API-Key") || context.headers.get("x-api-key");

	// Allow API keys via Authorization: Bearer sk_...
	if (!apiKeyHeader) {
		const authHeader =
			context.headers.get("Authorization") ||
			context.headers.get("authorization");
		if (authHeader?.toLowerCase().startsWith("bearer ")) {
			const token = authHeader.slice("bearer ".length).trim();
			if (token.startsWith("sk_")) {
				apiKeyHeader = token;
			}
		}
	}

	if (!apiKeyHeader) {
		throw new AuthStrategyRejection("missing_credential", "Missing API key");
	}

	// Hash the API key to look it up
	const keyHash = await hashApiKey(apiKeyHeader);
	let apiKey = await withTransientD1ReadRetry(
		"auth.api_key",
		() => getApiKeyByHash(context.db, keyHash),
		{ timeoutMs: 5_000 },
	);

	// If primary hash doesn't match, check if this is a previous (rotated) key
	// within its grace period
	if (!apiKey) {
		apiKey = await withTransientD1ReadRetry(
			"auth.previous_api_key",
			() => getApiKeyByPreviousHash(context.db, keyHash),
			{ timeoutMs: 5_000 },
		);
	}

	if (!apiKey) {
		throw new AuthStrategyRejection("key_unknown", "Invalid API key");
	}
	// Cloud bootstrap keys were withdrawn; refuse any that still exist.
	if (apiKey.purpose === "external_agent_bootstrap")
		throw new AuthStrategyRejection(
			"key_withdrawn",
			"Bootstrap credentials are no longer accepted",
		);

	// Check status
	if (apiKey.status !== "active") {
		throw new AuthStrategyRejection(
			"key_inactive",
			`API key is ${apiKey.status}`,
		);
	}

	// Check expiration
	if (apiKey.expiresAt && new Date(apiKey.expiresAt) <= new Date()) {
		throw new AuthStrategyRejection("key_expired", "API key has expired");
	}

	// Check IP allowlist
	const allowedIps = apiKey.ipAllowlist;
	if (allowedIps && allowedIps.length > 0) {
		// Only Cloudflare sets CF-Connecting-IP; X-Forwarded-For is
		// caller-controlled, so a request without the former is refused.
		const clientIp = context.headers.get("CF-Connecting-IP");
		if (!clientIp || !allowedIps.some((ip) => matchesIpOrCidr(clientIp, ip))) {
			throw createError(ErrorCodes.FORBIDDEN, "IP address not in allowlist");
		}
	}

	// Store API key info in context
	context.apiKey = {
		id: apiKey.id,
		organizationId: apiKey.organizationId,
		name: apiKey.name,
		purpose: apiKey.purpose,
		scopes: apiKey.scopes ?? undefined,
	};

	// Set organization ID from API key
	context.organizationId = apiKey.organizationId;
	context.authType = "apikey";

	const ip = context.headers.get("CF-Connecting-IP") || undefined;
	const userAgent = context.headers.get("User-Agent") || undefined;
	const usagePromise = enqueueApiKeyUsage(context.env, context.apiKey, {
		ipAddress: ip,
		userAgent,
	}).catch((error) => {
		console.warn(
			JSON.stringify({
				event: "api_key_usage_queue.enqueue_failed",
				exception: safeExceptionTopology(error),
			}),
		);
	});
	if (context.waitUntil) {
		context.waitUntil(usagePromise);
	} else {
		await usagePromise;
	}
}
