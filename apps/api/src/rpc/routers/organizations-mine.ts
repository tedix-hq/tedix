/** Caller-scoped organization membership lists. */
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import { getDescopeManagement } from "../../lib/descope-management";
import type { JWTPayload } from "@tedix/auth/types";
import {
	getOrganizationAggregatorGateways,
	getUserOrganizationMemberships,
	getUserOsMemberships,
} from "@tedix/db/queries/member-memberships";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuthorization } from "../orpc-authorization";
import { normalizeMemberRole } from "./organizations-descope-membership";
import {
	authedOrganizationsOs,
	filterGrantableOverrides,
	gatewayUrl,
} from "./organizations-base";

/**
 * Cross-check D1 org memberships against the user's LIVE Descope tenant
 * grants — a defense against drift between D1 (Tedix's local membership
 * cache) and Descope (identity source of truth). Tedix JWTs only carry the
 * current tenant's claims, so this can no longer be answered from the token;
 * it queries the Descope Management API directly instead, which is also
 * strictly more correct than the old JWT-snapshot check (immune to the
 * "switched to org A, still see org B" stale-token class of bug).
 */
async function filterMembershipsByLiveDescopeTenants<
	T extends {
		organizationType: "personal" | "organization";
		descopeTenantId: string | null;
	},
>(memberships: T[], descopeUserId: string, env: CloudflareEnv): Promise<T[]> {
	const personalTenantId = `personal_${descopeUserId}`;
	const mgmt = getDescopeManagement(env);
	let liveTenantIds: Set<string> | null = null;
	if (mgmt) {
		try {
			const resp = await mgmt.management.user.loadByUserId(descopeUserId);
			liveTenantIds = new Set(
				(resp.data?.userTenants ?? []).map((t) => t.tenantId),
			);
		} catch (error) {
			console.warn(
				"[organizations.listMine] Failed to load live Descope tenants — trusting D1 membership instead",
				{ exception: safeExceptionTopology(error) },
			);
		}
	}

	// No management key configured, or the live check errored: trust D1 alone
	// rather than hiding every non-personal org on a transient failure.
	if (!liveTenantIds) return memberships;

	return memberships.filter((membership) => {
		const tenantId = membership.descopeTenantId;
		if (!tenantId) return false;
		if (tenantId === personalTenantId) return true;
		if (membership.organizationType === "personal") return false;
		return liveTenantIds.has(tenantId);
	});
}

function mapMembership(
	m: Awaited<ReturnType<typeof getUserOrganizationMemberships>>[number],
) {
	return {
		member: {
			id: m.member.id,
			organizationId: m.member.organizationId,
			descopeUserId: m.member.descopeUserId,
			email: m.member.email,
			name: m.member.name,
			avatarUrl: m.member.avatarUrl,
			role: normalizeMemberRole(m.member.role),
			customPermissions: filterGrantableOverrides(m.member.customPermissions),
			status: m.member.status,
			invitedAt: m.member.invitedAt,
			invitedBy: m.member.invitedBy,
			inviteAcceptedAt: m.member.inviteAcceptedAt,
			lastActiveAt: m.member.lastActiveAt,
			createdAt: m.member.createdAt,
			updatedAt: m.member.updatedAt,
		},
		organizationId: m.organizationId,
		organizationName: m.organizationName,
		organizationSlug: m.organizationSlug,
		organizationLogoUrl: m.organizationLogoUrl,
		organizationType: m.organizationType,
		descopeTenantId: m.descopeTenantId,
		appsCount: m.appsCount,
		tediCount: m.tediCount,
	};
}

/**
 * Contract-based listMine procedure implementation
 * Lists all organizations the current user is a member of
 */
export const listMineContract = authedOrganizationsOs.listMine
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a human subject and returns only that subject's organization memberships.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => {
		const { db, user } = context as BaseContext & { user?: JWTPayload };
		const { activeOnly, limit = 50, offset = 0 } = input;

		if (!user?.sub) {
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"User authentication required",
			);
		}

		const memberships = await filterMembershipsByLiveDescopeTenants(
			await getUserOrganizationMemberships(db, user.sub, {
				activeOnly,
			}),
			user.sub,
			context.env,
		);

		// Apply pagination manually since getUserOrganizationMemberships doesn't support it yet
		const paginatedMemberships = memberships.slice(offset, offset + limit);
		const total = memberships.length;

		return {
			data: paginatedMemberships.map(mapMembership),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + paginatedMemberships.length < total,
			},
		};
	});

/**
 * Contract-based listAllMine procedure implementation.
 *
 * DECISION (org-enumeration authority): unlike listMine, this does NOT filter by
 * the JWT's current `tenants` claim — it returns every organization the
 * authenticated user is a D1 member of (authority = D1 membership), each with its
 * resolved unified MCP gateway URL. Deliberate and bounded: READ-ONLY enumeration
 * of the caller's OWN memberships (gated on a user JWT with a verified `sub`), so
 * it exposes nothing the user can't already see in Tedix OS and grants NO cross-org
 * tool access (each gateway still enforces its own per-tenant consent). It lets a
 * per-gateway CLI login discover the user's other orgs without a second
 * account-level browser session.
 */
export const listAllMineContract = authedOrganizationsOs.listAllMine
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a human subject and enumerates only that subject's organization memberships.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => {
		const { db, user } = context as BaseContext & { user?: JWTPayload };
		const { activeOnly, limit = 50, offset = 0 } = input;

		if (!user?.sub) {
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"User authentication required",
			);
		}

		const memberships = await getUserOrganizationMemberships(db, user.sub, {
			activeOnly,
		});
		const gateways = await getOrganizationAggregatorGateways(
			db,
			memberships.map((m) => m.organizationId),
		);
		const gatewayFor = (
			organizationId: string,
		): { mcpGatewaySlug: string | null; mcpGatewayUrl: string | null } => {
			const gw = gateways.get(organizationId);
			if (!gw) return { mcpGatewaySlug: null, mcpGatewayUrl: null };
			return {
				mcpGatewaySlug: gw.slug,
				mcpGatewayUrl: gatewayUrl(
					gw,
					context.env.ENVIRONMENT,
					context.env.MCP_URL,
				),
			};
		};

		const paginatedMemberships = memberships.slice(offset, offset + limit);
		const total = memberships.length;

		return {
			data: paginatedMemberships.map((m) => ({
				...mapMembership(m),
				...gatewayFor(m.organizationId),
			})),
			pagination: {
				limit,
				offset,
				total,
				hasMore: offset + paginatedMemberships.length < total,
			},
		};
	});

/**
 * Tenant-neutral apex launcher inventory. D1 membership is the authority and
 * the query owner applies both active-membership and features.os gates,
 * so the browser never receives non-launchable organizations to filter.
 */
export const listOsMineContract = authedOrganizationsOs.listOsMine
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"The handler requires a human subject and returns only that subject's active OS-provisioned memberships.",
			},
			"apps:read",
		),
	)
	.handler(async ({ input, context }) => {
		const { db, user } = context as BaseContext & { user?: JWTPayload };
		const { limit = 50, offset = 0 } = input;
		if (!user?.sub) {
			throw createError(
				ErrorCodes.UNAUTHORIZED,
				"User authentication required",
			);
		}

		const memberships = await getUserOsMemberships(db, user.sub);
		const data = memberships.slice(offset, offset + limit);
		return {
			data,
			pagination: {
				limit,
				offset,
				total: memberships.length,
				hasMore: offset + data.length < memberships.length,
			},
		};
	});
