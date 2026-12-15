import { withIdentityRoutingSnapshot } from "@tedix/db/identity-routing-cache";
import {
	D1ReadTimeoutError,
	isTransientD1ReadError,
} from "@tedix/db/utils/d1-retry";
import { ORPCError } from "@orpc/server";
import {
	EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER,
	OWNER_HOST_SESSION_HEADER,
} from "@tedix/api-contract/contracts/external-agent-identity";
import { decodeTokenUnsafe, isUserToken, validateToken } from "@tedix/auth/jwt";
import { resolveLocalDemoUser } from "@tedix/auth/local-demo";
import { demoSendingBlock } from "@tedix/api-contract/utils/demo-sending-gate";
import { extractTediRuntimeApiScopes } from "@tedix/auth/tedi-identity";
import {
	extractJwtScopes,
	extractTediJwtClaims,
	getTenantId,
	type JWTPayload,
} from "@tedix/auth/types";
import { getMemberByUserId } from "@tedix/db/queries/organization-members";
import { bindBrowserAgentSeat } from "./browser-agent-seat";
import {
	getOrganizationByDescopeId,
	getOrganizationById,
} from "@tedix/db/queries/organizations";
import {
	extractBearerToken,
	isServiceBinding,
} from "@tedix/worker-kit/request-auth";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { measureMiningPhase } from "../lib/mining-phase-timing";
import type { BaseContext } from "./context";
import {
	base,
	createError,
	ErrorCodes,
	isAuthInfrastructureError,
} from "./orpc";
import {
	resolveOrganizationForIdentityToken,
	resolveCanonicalUserId,
	authenticateUserJwt,
	authenticateM2MJwt,
	authenticateTediJwt,
	authenticateApiKey,
	bindForwardedOwnerHostSession,
} from "./orpc-authentication";

/**
 * Copy the MCP gateway's end-user and scope headers onto the context. Call
 * only after the request is known to come over the trusted service binding.
 * The end user is the Descope id of the HUMAN whose OAuth session made the
 * gateway call (95dff537): provenance, never `context.user`. The scopes are
 * the capability scopes the gateway resolved for the call.
 */
export function readGatewayIdentityHeaders(context: BaseContext): void {
	if (!context.gatewayEndUserId) {
		const endUser = context.headers.get("X-Tedix-End-User-Id");
		if (endUser && /^[A-Za-z0-9_-]{4,128}$/.test(endUser)) {
			context.gatewayEndUserId = endUser;
		}
	}
	if (!context.tediScopes) {
		const tediScopesHeader = context.headers.get("X-Tedix-Tedi-Scopes");
		if (tediScopesHeader) {
			context.tediScopes = tediScopesHeader.split(/\s+/).filter(Boolean);
		}
	}
}

/**
 * Copy the MCP gateway's machine identity onto a service-binding context: the
 * end-user and scope headers, the verified external-agent principal, session
 * and client record, and the declared-tool authorization. withServiceAuth
 * leaves all of these unread; call this only after the request is known to
 * arrive over the trusted service binding.
 */
export function readGatewayAgentIdentityHeaders(context: BaseContext): void {
	if (!isServiceBinding(context.headers)) return;
	readGatewayIdentityHeaders(context);
	if (
		context.headers.get("X-Tedix-Caller-Type") === "mcp-edge-external-agent"
	) {
		const principalId = context.headers.get(
			"X-Tedix-External-Agent-Principal-Id",
		);
		const sessionId = context.headers.get("X-Tedix-External-Agent-Session-Id");
		const clientRecordId = context.headers.get(
			"X-Tedix-External-Agent-Client-Record-Id",
		);
		const uuid =
			/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
		if (
			!principalId ||
			!sessionId ||
			!clientRecordId ||
			!uuid.test(principalId) ||
			!uuid.test(sessionId) ||
			clientRecordId.length > 300 ||
			!/^[A-Za-z0-9._:-]+$/.test(clientRecordId)
		) {
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"Malformed external-agent service-binding identity",
			);
		}
		context.externalAgentPrincipalId = principalId;
		context.externalAgentSessionId = sessionId;
		context.externalAgentClientRecordId = clientRecordId;
	}
	context.serviceBindingAuthorization = resolveMcpServiceBindingAuthorization(
		context.headers,
		context,
	);
}

/**
 * Service binding authentication (Worker-to-Worker only).
 *
 * Used for internal endpoints that should NOT be publicly accessible:
 * - syncFromDescope (MCP service calls via binding)
 * - analytics tracking (MCP internal calls via binding)
 *
 * No token fallback — service binding is the only accepted path.
 * Callers must use wrangler service bindings (API_SERVICE) to reach these endpoints.
 */
export const withServiceAuth = base.middleware(async ({ context, next }) => {
	if (isServiceBinding(context.headers)) {
		context.authType = "service-binding";
		return next({ context });
	}

	// No token fallback — service binding is the only accepted path
	throw createError(
		ErrorCodes.UNAUTHORIZED,
		"Service binding required. Direct HTTP with service tokens is no longer supported. Ensure API_SERVICE binding is configured in wrangler.jsonc.",
	);
});

/**
 * Tedi authentication middleware (V2).
 *
 * Validates Descope JWT from tedi containers and extracts identity:
 * - tediId: from top-level JWT claim
 * - descopeUserId: from JWT template ({{user.userId}})
 * - entityType: "tedi"
 *
 * Also accepts service binding passthrough from apps/tedi Worker.
 *
 * Used by: mcpCredentials.resolve, connections (tedi endpoints)
 */
export const withTediAuth = base.middleware(async ({ context, next }) => {
	// Service Binding detection
	if (isServiceBinding(context.headers)) {
		context.authType = "service-binding";
		if (!context.organizationId) {
			context.organizationId =
				await resolveServiceBindingOrganizationId(context);
		}
		return next({ context });
	}

	const authHeader =
		context.headers.get("Authorization") ??
		context.headers.get("authorization");
	if (!authHeader?.startsWith("Bearer ")) {
		throw createError(ErrorCodes.UNAUTHORIZED, "Missing Authorization header");
	}

	const token = authHeader.slice("Bearer ".length);
	if (!token.startsWith("eyJ")) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Invalid token format — expected JWT",
		);
	}

	try {
		const payload = await validateToken(token, {
			projectId: context.env.DESCOPE_PROJECT_ID,
			baseUrl: context.env.DESCOPE_BASE_URL,
			allowTediJwt: true,
			auditClaims: {
				surface: "api:rpc.tedi-auth",
				expected: [context.env.DESCOPE_PROJECT_ID],
			},
		});

		const { claims: tediClaims, error: tediClaimError } =
			extractTediJwtClaims(payload);
		if (!tediClaims) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				tediClaimError ?? "Not a tedi JWT — missing first-class tedi claims",
			);
		}

		context.authType = "tedi";
		context.tediId = tediClaims.tediId;
		context.descopeUserId = tediClaims.descopeUserId;
		context.tediScopes = extractTediRuntimeApiScopes(payload);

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
				console.warn(
					"[Auth] Tedi JWT middleware: failed to resolve org from tenant claim",
					{ exception: safeExceptionTopology(error) },
				);
			}
		}

		// Cross-tedi guard
		const tediIdHeader =
			context.headers.get("X-Tedix-Tedi-Id") ??
			context.headers.get("x-tedix-tedi-id");
		if (tediIdHeader && tediIdHeader !== tediClaims.tediId) {
			throw createError(
				ErrorCodes.FORBIDDEN,
				"X-Tedix-Tedi-Id header does not match JWT tediId claim",
			);
		}

		return next({ context });
	} catch (error) {
		if (error instanceof ORPCError) throw error;
		const message =
			error instanceof Error ? error.message : "Token validation failed";
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			`Tedi JWT validation failed: ${message}`,
		);
	}
});

export const FORWARDED_AUTH_HEADER = "X-Forwarded-Authorization";
const MCP_EDGE_USER_CALLER_TYPE = "mcp-edge-user";
const MCP_EDGE_CALLER_SCOPES_HEADER = "X-Tedix-Mcp-Caller-Scopes";

function getServiceBindingOrganizationHeader(headers: Headers): string | null {
	return headers.get("X-Tedix-Org-Id") ?? headers.get("x-tedix-org-id");
}

function isDescopeTenantId(value: string): boolean {
	return /^(org_|personal_|T\d)/.test(value);
}

function isForwardedMcpUserCall(headers: Headers): boolean {
	const callerType =
		headers.get("X-Tedix-Caller-Type") ?? headers.get("x-tedix-caller-type");
	return callerType === MCP_EDGE_USER_CALLER_TYPE;
}

const EXTERNAL_AGENT_WORKLOAD_EXCHANGE_PATHS = new Set([
	"/rpc/externalAgentIdentity/authorizeWorkloadSession",
	"/rpc/externalAgentIdentity/issueMcpCredential",
]);

export function isExternalAgentWorkloadExchangeCall(
	headers: Headers,
	url: URL,
): boolean {
	return (
		headers.get("X-Tedix-Caller-Type") ===
			EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER &&
		EXTERNAL_AGENT_WORKLOAD_EXCHANGE_PATHS.has(url.pathname)
	);
}

/** The organization a trusted service-binding caller is scoped to. */
export async function resolveServiceBindingOrganizationId(
	context: BaseContext,
): Promise<string | undefined> {
	const serviceOrgId = getServiceBindingOrganizationHeader(context.headers);
	if (!serviceOrgId) return undefined;
	// Bootstrap marker for service-owned billing/voice calls, not tenant or
	// cross-org authority. Resource guards require a configured principal.
	if (serviceOrgId === "system") return "system";

	let org;
	try {
		org = isDescopeTenantId(serviceOrgId)
			? await getOrganizationByDescopeId(context.db, serviceOrgId)
			: await getOrganizationById(context.db, serviceOrgId);
	} catch (err) {
		console.warn("[withAuth] Service-binding org lookup failed", {
			exception: safeExceptionTopology(err),
		});
		throw new ORPCError(ErrorCodes.SERVICE_UNAVAILABLE, {
			message: "Service-binding organization lookup is temporarily unavailable",
			data: { retryable: true },
			cause: err,
		});
	}
	if (!org) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Service-binding organization not found",
		);
	}
	return org.id;
}

async function resolveForwardedMcpUserOrganization(
	context: BaseContext,
): Promise<{ id: string; descopeTenantId: string | null } | null> {
	const serviceOrgId = getServiceBindingOrganizationHeader(context.headers);
	if (!serviceOrgId) return null;

	const org = isDescopeTenantId(serviceOrgId)
		? await getOrganizationByDescopeId(context.db, serviceOrgId)
		: await getOrganizationById(context.db, serviceOrgId);
	if (!org) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Forwarded MCP user organization not found",
		);
	}

	return {
		id: org.id,
		descopeTenantId: org.descopeTenantId ?? null,
	};
}

async function authenticateForwardedMcpUserJwt(
	context: BaseContext,
): Promise<void> {
	const token = extractBearerToken(
		context.headers.get(FORWARDED_AUTH_HEADER) ??
			context.headers.get(FORWARDED_AUTH_HEADER.toLowerCase()),
	);
	if (!token) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Missing forwarded MCP user token",
		);
	}

	// Forwarded calls arrive only over the service-binding InternalEntrypoint
	// (public ingress strips the marker) from the MCP edge, which has ALREADY
	// cryptographically validated this token (signature, audience, issuer,
	// expiry) before forwarding. Re-validating it
	// via Descope validateSession here added a per-forwarded-call round-trip whose
	// transient failures poisoned whole Code Mode executions as 401s on the
	// forwarded path (tedis/memory). Trust the edge's validation — decode the
	// token for its claims, with local safety checks (decodable, not expired,
	// user token / not a tedi). This matches the trust model of plain
	// service-binding tool calls, which re-validate nothing.
	// Local MCP validates the demo credential at loopback ingress. Its binding
	// uses an internal URL, so retain the explicit local-runner flag here.
	const localDemoUser = resolveLocalDemoUser({
		environment: context.env.ENVIRONMENT,
		projectId: context.env.DESCOPE_PROJECT_ID,
		token,
		url: context.url,
		enabled:
			(context.env as CloudflareEnv & { TEDIX_LOCAL_DEMO_ENABLED?: string })
				.TEDIX_LOCAL_DEMO_ENABLED === "true",
	});
	const payload = localDemoUser ?? decodeTokenUnsafe(token);
	if (!payload) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Forwarded MCP user token is not decodable",
		);
	}
	if (typeof payload.exp === "number" && payload.exp * 1000 <= Date.now()) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Forwarded MCP user token is expired",
		);
	}
	if (!isUserToken(payload)) {
		throw createError(
			ErrorCodes.UNAUTHORIZED,
			"Forwarded MCP user token is not a user token",
		);
	}
	context.user = payload;
	// The trusted MCP binding carries the installation's consent ceiling.
	// Keep the user identity, but do not let a widened refresh JWT restore
	// scopes the edge removed. Normalize every scope claim read by API guards.
	const edgeScopeHeader = context.headers.get(MCP_EDGE_CALLER_SCOPES_HEADER);
	if (edgeScopeHeader !== null) {
		const edgeScopes = new Set(edgeScopeHeader.split(/\s+/).filter(Boolean));
		const scopes = localDemoUser
			? [...edgeScopes]
			: extractJwtScopes(payload).filter((scope) => edgeScopes.has(scope));
		context.user.scopes = scopes;
		context.user.scope = scopes.join(" ");
		context.user.scp = scopes.join(" ");
	}
	context.authType = "user";
	const serviceOrgId = getServiceBindingOrganizationHeader(context.headers);
	const forwardedSubject = payload.sub;
	// Canonical gateway targets already identify the membership partition. Read
	// it alongside organization validation; both must succeed before dispatch.
	const memberRead =
		serviceOrgId && !isDescopeTenantId(serviceOrgId) && forwardedSubject
			? measureMiningPhase(context, "auth.membership", () =>
					getMemberByUserId(context.db, serviceOrgId, forwardedSubject),
				)
			: undefined;
	const [userId, targetOrg, earlyMember] = await Promise.all([
		measureMiningPhase(context, "auth.user", () =>
			resolveCanonicalUserId(context, payload),
		),
		measureMiningPhase(context, "auth.organization", () =>
			resolveForwardedMcpUserOrganization(context),
		),
		memberRead,
	]);
	context.userId = userId;
	if (!targetOrg) {
		if (context.headers.get(OWNER_HOST_SESSION_HEADER)) {
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"An owner-host Agent-Session requires an organization-scoped call",
			);
		}
		return;
	}
	if (!context.user.sub) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Forwarded MCP user token is missing a subject",
		);
	}

	const userSubject = context.user.sub;
	const member = memberRead
		? earlyMember
		: await measureMiningPhase(context, "auth.membership", () =>
				getMemberByUserId(context.db, targetOrg.id, userSubject),
			);
	const forwardedContext = resolveForwardedMcpUserTenantContext({
		targetOrg,
		memberRole: member?.role,
	});
	if (!forwardedContext) {
		// Platform scope lets the MCP edge address another organization, but a
		// forwarded person still needs membership there. Say so plainly: agents
		// sweeping every organization otherwise retry the whole sweep.
		throw createError(
			ErrorCodes.FORBIDDEN,
			`You are not a member of organization ${targetOrg.id}. Platform scope does not grant access to an organization you do not belong to; retrying will not help. Omit organizationId to use your own organization.`,
		);
	}

	context.organizationId = forwardedContext.organizationId;
	context.userMembershipKind =
		member?.status === "active" ? member.kind : undefined;
	if (member) {
		context.organizationMembership = {
			...member,
			subject: userSubject,
		};
	}
	if (forwardedContext.userRole) {
		context.userRole = forwardedContext.userRole;
	}
	if (forwardedContext.activeTenantId) {
		context.user.dct = forwardedContext.activeTenantId;
	}
	await bindForwardedOwnerHostSession(context, targetOrg.id, member);
}

/**
 * Resolve the forwarded MCP user's role/tenant context for the target org.
 *
 * Membership is decided entirely by `memberRole` (a live D1 lookup the caller
 * already performed via `getMemberByUserId`) — Tedix JWTs only carry the
 * current tenant's claims, so the forwarded token cannot itself confirm
 * membership in a different target org.
 */
export function resolveForwardedMcpUserTenantContext({
	targetOrg,
	memberRole,
}: {
	targetOrg: { id: string; descopeTenantId: string | null };
	memberRole?: string;
}): {
	organizationId: string;
	userRole?: string;
	activeTenantId?: string;
} | null {
	if (!memberRole) return null;

	return {
		organizationId: targetOrg.id,
		userRole: memberRole,
		activeTenantId: targetOrg.descopeTenantId ?? undefined,
	};
}

/**
 * Authentication middleware with dedupe pattern
 *
 * This middleware implements the oRPC dedupe pattern:
 * - If auth context is already populated (user, serviceAccount, or apiKey), skip validation
 * - If not authenticated, try all auth strategies in order
 * - On success, populates context fields; on failure, throws UNAUTHORIZED
 *
 * Supports 3 authentication strategies (tried in order):
 * 1. User JWT (Tedix OS and other human-facing surfaces)
 * 2. M2M JWT (service accounts via client_credentials)
 * 3. API Key (testing, automation)
 *
 * Note: scope enforcement is applied per-procedure via createScopeMiddleware().
 *
 * Usage in routers:
 * ```typescript
 * import { withAuth } from "../orpc";
 * const os = implement(contract).$context<BaseContext>();
 * export const router = os.router({
 *   myProcedure: os.myProcedure
 *     .use(withAuth)
 *     .handler(async ({ context }) => { ... })
 * });
 * ```
 *
 * Both handlers authenticate here and only here: `/rpc/*` and `/v1/*` each build
 * a bare context via `createContext()` and run this middleware in the chain.
 * There is no Hono-level pre-authentication step for the REST surface — an
 * earlier `authenticateRequest()` helper described that design but was never
 * wired up, so it has been deleted. Nested in-process calls reuse the verified
 * forwarded identity within the same request, but still run their own guards.
 */
const forwardedIdentities = new WeakMap<JWTPayload, readonly unknown[]>();

function forwardedIdentityBinding(context: BaseContext) {
	return [
		context.db,
		context.env,
		context.headers,
		JSON.stringify([...context.headers]),
		context.organizationId,
		context.userId,
		context.ownerHostSessionId,
		context.browserAgentSeat,
		context.organizationMembership,
		context.userRole,
		context.userMembershipKind,
		context.userPermissionOverrides,
		context.descopeUserId,
		context.crossTenantOverrideActive,
		JSON.stringify(context.user),
	];
}

export const withAuth = base.middleware(async (options, input) => {
	const { context } = options;
	// `bun run-local --demo` serves sample data: sending and scheduling stay off.
	if (
		(context.env as CloudflareEnv & { TEDIX_DEMO_SENDING_OFF?: string })
			.TEDIX_DEMO_SENDING_OFF === "true"
	) {
		const block = demoSendingBlock(options.path.join("/"), input);
		if (block) throw createError(ErrorCodes.FORBIDDEN, block.message);
	}
	const next: typeof options.next = async (...args) => {
		if (context.apiKey?.purpose === "external_agent_bootstrap")
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Bootstrap credentials are no longer accepted",
			);
		if (!context.env.AGENT_REVIEW_PROJECT_ID) return options.next(...args);
		const { guardAgentReviewAccess } =
			await import("../services/agent-review-access");
		return guardAgentReviewAccess(
			context,
			input,
			async () => options.next(...args),
			options.path,
		);
	};
	// Console credentials never inherit service-binding or general tedi authority.
	const consoleToken = extractBearerToken(context.headers.get("Authorization"));
	if (consoleToken?.startsWith("tcs_")) {
		if (options.path.join(".") !== "tediConsole.read")
			throw createError(ErrorCodes.FORBIDDEN, "Console sessions are read-only");
		const { authenticateTediConsoleSession } =
			await import("./tedi-console-auth");
		await authenticateTediConsoleSession(context, consoleToken);
		return next({ context });
	}

	// Service binding detection: trusted Worker-to-Worker transport. When the
	// MCP edge forwards a human caller token, authenticate and authorize as that
	// user instead of treating the transport as the principal.
	if (isServiceBinding(context.headers)) {
		const callerType = context.headers.get("X-Tedix-Caller-Type");
		if (callerType === EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER) {
			if (!isExternalAgentWorkloadExchangeCall(context.headers, context.url)) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"External-agent workload exchange is not valid for this procedure",
				);
			}
			context.authType = "service-binding";
			// The signed workload assertion is the tenant authority. The targeted
			// router resolves its canonical principal before establishing org scope;
			// never trust X-Tedix-Org-Id on this public bootstrap path.
			context.organizationId = undefined;
			return next({ context });
		}
		if (isForwardedMcpUserCall(context.headers)) {
			// The forwarded token is trusted as already verified, so it is honoured
			// only from the gateway's own entrypoint. Any other Worker on the
			// internal binding sending these headers could otherwise act as any
			// user by forwarding a token it made up.
			if (context.serviceBindingPrincipal !== "mcp-edge") {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"A forwarded user identity is accepted only from the MCP gateway",
				);
			}
			const verified = context.user && forwardedIdentities.get(context.user);
			if (
				verified &&
				context.authType === "user" &&
				forwardedIdentityBinding(context).every(
					(value, i) => value === verified[i],
				) &&
				(typeof context.user?.exp !== "number" ||
					context.user.exp * 1000 > Date.now())
			)
				return next({ context });
			try {
				await measureMiningPhase(context, "auth.forwarded", () =>
					withIdentityRoutingSnapshot(context.db, () =>
						authenticateForwardedMcpUserJwt(context),
					),
				);
				await bindBrowserAgentSeat(context);
				if (context.user)
					forwardedIdentities.set(
						context.user,
						forwardedIdentityBinding(context),
					);
			} catch (error) {
				if (error instanceof ORPCError) throw error;
				// Token/permission failures above are explicit ORPCErrors. An
				// unexpected identity lookup failure is not an invalid credential:
				// preserve the cause without exposing SQL or triggering login loops.
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Forwarded MCP identity resolution is temporarily unavailable",
					error,
				);
			}
			return next({ context });
		}

		context.authType = "service-binding";
		if (!context.organizationId) {
			context.organizationId =
				await resolveServiceBindingOrganizationId(context);
		}
		// Acting user (kernel direct reads): a forwarded user-id claim from
		// the trusted service-binding caller (apps/mcp home tools), so downstream
		// can resolve the user's own provider connection. NOT an auth grant —
		// service-binding scopes still apply; this only carries the identity.
		if (!context.descopeUserId) {
			const actingUser =
				context.headers.get("X-Tedix-Acting-User") ??
				context.headers.get("x-tedix-acting-user");
			if (actingUser) context.descopeUserId = actingUser;
		}
		const approvedToolUser = context.headers.get("X-Tedix-Approved-Tool-User");
		if (approvedToolUser) {
			if (
				context.serviceBindingPrincipal !== "mcp-edge" ||
				!context.organizationId
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Approved tool authority requires the MCP gateway",
				);
			const member = await getMemberByUserId(
				context.db,
				context.organizationId,
				approvedToolUser,
			);
			if (
				member?.status !== "active" ||
				!["owner", "admin"].includes(member.role)
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"The approver is no longer an active owner or admin",
				);
			context.userRole = member.role;
			context.approvedToolUserId = approvedToolUser;
		}
		// Tedi principal: the MCP edge forwards the calling tedi's id and the
		// capability scopes it resolved from D1 `tedis.mcp_capability_profile`.
		// This IS an authority grant — `isPlatformPrincipal()` honors `platform:admin`
		// in `tediScopes`, which is how a `platform_admin` tedi (e.g. the CTO)
		// exercises cross-org platform operations. It cannot be re-derived from the
		// tedi's JWT (tedi tokens carry no roles), and it cannot be spoofed from
		// outside: these headers are only readable on the trusted Worker-to-Worker
		// binding. Deliberately does NOT populate `context.user` — a tedi is not a
		// human principal, so `user.sub`-keyed paths (e.g. createOrganization's
		// creator branch, listOrganizations' `authType === "user"` gate) stay
		// closed to tedis and must name an explicit owner instead.
		if (!context.tediId) {
			const tediIdHeader =
				context.headers.get("X-Tedix-Tedi-Id") ??
				context.headers.get("x-tedix-tedi-id");
			if (tediIdHeader) context.tediId = tediIdHeader;
		}
		readGatewayAgentIdentityHeaders(context);
		// Token exchange pilot: a forwarded exchanged token must verify for this
		// exact procedure and then narrows the call to its scopes. With the
		// pilot off the header is ignored and nothing changes.
		const exchangedToken = context.headers.get("X-Tedix-Exchanged-Token");
		// A nested in-process call reuses the context; its token is already
		// consumed and keeps narrowing the inner call.
		if (
			exchangedToken &&
			!context.exchangedToken &&
			(context.env as CloudflareEnv & { TOKEN_EXCHANGE_PILOT?: string })
				.TOKEN_EXCHANGE_PILOT === "on"
		) {
			const { verifyForwardedExchangedToken } =
				await import("../services/token-exchange-broker");
			let claims: Awaited<ReturnType<typeof verifyForwardedExchangedToken>>;
			try {
				claims = await verifyForwardedExchangedToken(
					context,
					exchangedToken,
					options.path.join("/"),
				);
			} catch (error) {
				if (error instanceof Error && error.name === "TokenExchangeRefused")
					throw createError(ErrorCodes.UNAUTHORIZED, error.message);
				throw createError(
					ErrorCodes.SERVICE_UNAVAILABLE,
					"Exchanged token verification is temporarily unavailable",
				);
			}
			context.exchangedToken = {
				jti: claims.jti,
				subject: claims.sub,
				actorChain: claims.actorChain,
				scopes: claims.scopes,
			};
			context.tediScopes = claims.scopes;
		}
		return next({ context });
	}

	// DEDUPE PATTERN: Skip authentication if already done
	// This allows auth to run either at Hono level (REST) or in middleware (RPC)
	const alreadyAuthenticated =
		context.user !== undefined ||
		context.serviceAccount !== undefined ||
		context.apiKey !== undefined;

	if (!alreadyAuthenticated) {
		// Strategy 1: Try User JWT authentication
		try {
			await withIdentityRoutingSnapshot(context.db, () =>
				authenticateUserJwt(context),
			);
		} catch (userJwtError) {
			if (isAuthInfrastructureError(userJwtError)) throw userJwtError;
			if (
				userJwtError instanceof ORPCError &&
				userJwtError.code === ErrorCodes.FORBIDDEN
			) {
				throw userJwtError;
			}
			// Strategy 2: Try M2M JWT authentication
			try {
				await authenticateM2MJwt(context);
			} catch (m2mJwtError) {
				// Strategy 3: Try Tedi V2 JWT authentication
				try {
					await authenticateTediJwt(context);
				} catch (tediJwtError) {
					// Strategy 4: Try API Key authentication
					try {
						await withIdentityRoutingSnapshot(context.db, () =>
							authenticateApiKey(context),
						);
					} catch (apiKeyError) {
						// A key was presented but its lookup did not finish. Answering
						// 401 would tell the host its working key is invalid.
						if (
							apiKeyError instanceof D1ReadTimeoutError ||
							isTransientD1ReadError(apiKeyError)
						) {
							if (
								options.path.join(".") ===
								"tedis.getEmbeddedProviderAvailability"
							) {
								console.warn(
									"[Auth] Embedded provider availability could not verify the API key",
									{
										event: "tedix.embedded_provider_availability.unavailable",
										exception: safeExceptionTopology(apiKeyError),
									},
								);
								// No provider data is disclosed when identity cannot be
								// verified; the host gets a typed, fail-closed answer.
								return {
									output: { enabled: false, unavailable: true },
									context,
								};
							}
							throw createError(
								ErrorCodes.SERVICE_UNAVAILABLE,
								"Database temporarily unavailable; retry shortly",
							);
						}
						// All strategies failed
						const details = {
							userJwt:
								userJwtError instanceof Error
									? userJwtError.message
									: "Invalid user JWT",
							m2mJwt:
								m2mJwtError instanceof Error
									? m2mJwtError.message
									: "Invalid M2M JWT",
							tediJwt:
								tediJwtError instanceof Error
									? tediJwtError.message
									: "Invalid tedi JWT",
							apiKey:
								apiKeyError instanceof Error
									? apiKeyError.message
									: "Invalid API key",
						};
						console.warn(
							"[Auth] All auth strategies failed:",
							JSON.stringify(details),
						);
						throw createError(
							ErrorCodes.UNAUTHORIZED,
							"Authentication failed: No valid credentials provided",
							details,
						);
					}
				}
			}
		}
	}

	// Note: scope enforcement is handled via createScopeMiddleware(requiredScope)
	// on a per-procedure basis (see comment below).

	if (!alreadyAuthenticated) await bindBrowserAgentSeat(context);
	return next({ context });
});

export function resolveMcpServiceBindingAuthorization(
	headers: Headers,
	context: Pick<
		BaseContext,
		"externalAgentPrincipalId" | "tediId" | "tediScopes"
	>,
): BaseContext["serviceBindingAuthorization"] {
	const toolId = headers.get("X-Tedix-Mcp-Tool-Id");
	if (!toolId || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,199}$/.test(toolId)) {
		return undefined;
	}
	// apps/mcp has already authenticated the Worker-to-Worker transport and
	// resolved the declared tool before stamping this header. A skill-runtime
	// bridge carries the tedi identity but deliberately does not carry a
	// bearer-token-derived scope list; requiring that optional list here made
	// every declared MCP tool fail at the API hop. The identity is still required
	// so a bare service binding cannot turn an arbitrary header into authority.
	const hasTediAuthority = Boolean(context.tediId);
	if (!hasTediAuthority && !context.externalAgentPrincipalId) return undefined;
	return { source: "mcp-tool", toolId };
}
