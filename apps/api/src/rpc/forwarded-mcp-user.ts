import { ORPCError } from "@orpc/server";
import {
	EXTERNAL_AGENT_WORKLOAD_EXCHANGE_CALLER,
	OWNER_HOST_SESSION_HEADER,
} from "@tedix/api-contract/contracts/external-agent-session-schemas";
import { PERSON_TERMINAL_HEADER } from "@tedix/api-contract/utils/billing-figure-tools";
import { decodeTokenUnsafe, isUserToken } from "@tedix/auth/jwt";
import { resolveLocalDemoUser } from "@tedix/auth/local-demo";
import { extractJwtScopes, isPlatformPrincipal } from "@tedix/auth/types";
import {
	getMemberByUserId,
	isActiveHumanMemberAnywhere,
} from "@tedix/db/queries/member-reads";
import {
	getOrganizationByDescopeId,
	getOrganizationById,
} from "@tedix/db/queries/organizations/records";
import { extractBearerToken } from "@tedix/worker-kit/request-auth";
import { measureMiningPhase } from "../lib/mining-phase-timing";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { BaseContext } from "./context";
import { createError, ErrorCodes } from "./orpc";
import { resolveCanonicalUserId } from "./descope-identity-resolution";
import { readMemberOverrides } from "./descope-rbac-role";
import { bindForwardedOwnerHostSession } from "./owner-host-session-binding";

export const FORWARDED_AUTH_HEADER = "X-Forwarded-Authorization";
const MCP_EDGE_USER_CALLER_TYPE = "mcp-edge-user";
const MCP_EDGE_CALLER_SCOPES_HEADER = "X-Tedix-Mcp-Caller-Scopes";

function getServiceBindingOrganizationHeader(headers: Headers): string | null {
	return headers.get("X-Tedix-Org-Id") ?? headers.get("x-tedix-org-id");
}

function isDescopeTenantId(value: string): boolean {
	return /^(org_|personal_|T\d)/.test(value);
}

export function isForwardedMcpUserCall(headers: Headers): boolean {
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

/**
 * Platform billing tools that change the organization named in their input. A
 * platform operator may call them for an organization they do not belong to.
 * Every procedure here must call `requirePlatformBillingAuthority` and read its
 * target from the input: the call carries no organization, role or membership.
 */
const PLATFORM_BILLING_TARGET_PROCEDURES = new Set([
	"billing.assignInternalPlan",
	"billing.endInternalPlan",
	"billing.grantUsageReset",
	"billing.setAccountCredits",
	"billing.grantTopUpCredits",
	"billing.correctBillingPeriod",
]);

async function mayBillWithoutMembership(
	context: BaseContext,
	subject: string,
	path: readonly string[],
): Promise<boolean> {
	return (
		PLATFORM_BILLING_TARGET_PROCEDURES.has(path.join(".")) &&
		isPlatformPrincipal(context) &&
		// Without a membership in the target, a browser agent seat would not be
		// recognized later, so its own memberships decide here.
		(await isActiveHumanMemberAnywhere(context.db, {
			descopeUserId: subject,
			userId: context.userId,
		}))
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

/** Returns whether nested calls in the same request may reuse this identity. */
export async function authenticateForwardedMcpUserJwt(
	context: BaseContext,
	path: readonly string[],
): Promise<boolean> {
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
		return true;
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
		if (await mayBillWithoutMembership(context, userSubject, path)) {
			// A named owner-host session needs a membership, so it is refused here.
			await bindForwardedOwnerHostSession(context, targetOrg.id, undefined);
			return false;
		}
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
	// `tedix usage` follows the same billing access as the Usage page, which a
	// member can also hold as a grant of their own.
	if (member && context.headers.get(PERSON_TERMINAL_HEADER) === "1")
		context.userPermissionOverrides = readMemberOverrides(member);
	if (forwardedContext.activeTenantId) {
		context.user.dct = forwardedContext.activeTenantId;
	}
	await bindForwardedOwnerHostSession(context, targetOrg.id, member);
	return true;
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
