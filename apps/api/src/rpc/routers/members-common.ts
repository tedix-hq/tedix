import { implement } from "@orpc/server";
import { membersContract } from "@tedix/api-contract/contracts/members";
import type { OrganizationPermission } from "@tedix/api-contract/schemas/user-settings";
import { isTenantGrantablePermission } from "@tedix/auth/rbac";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withAuth } from "../orpc-forwarded-identity";

/**
 * Verify the authenticated principal is scoped to the requested organization.
 */
export async function requireOrganizationAccess(
	context: BaseContext,
	organizationId: string,
) {
	const org = await getOrganizationById(context.db, organizationId);
	if (!org) {
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	}

	if (!context.organizationId || context.organizationId !== organizationId) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Organization access denied for this resource",
		);
	}

	return org;
}

/**
 * Get Descope tenant ID from D1 organization
 */
export async function getDescopeTenantId(
	db: ReturnType<typeof import("@tedix/db/client").createDbClient>,
	organizationId: string,
): Promise<string | null> {
	const org = await getOrganizationById(db, organizationId);

	if (!org) {
		throw createError(ErrorCodes.NOT_FOUND, "Organization not found");
	}

	return org.descopeTenantId ?? null;
}

/**
 * Create the contract implementer with base context
 * This enforces type safety between contract and implementation
 */
const membersOs = implement(membersContract).$context<BaseContext>();

/**
 * Create authenticated implementer - ALL procedures inherit auth
 * This ensures all member endpoints require authentication
 */
export const authedMembersOs = membersOs.use(withAuth);

/**
 * Helper to format member response
 */
export function formatMemberResponse(m: {
	id: string;
	organizationId: string;
	descopeUserId: string;
	userId?: string | null;
	kind?: "human" | "external_agent" | "browser_agent";
	representedUserId?: string | null;
	representedUserName?: string | null;
	tediId?: string | null;
	email: string;
	name: string | null;
	avatarUrl: string | null;
	role: string;
	customPermissions: unknown;
	status: string | null;
	invitedAt: string | null;
	invitedBy: string | null;
	inviteAcceptedAt: string | null;
	lastActiveAt: string | null;
	createdAt: string | null;
	updatedAt: string | null;
}) {
	return {
		id: m.id,
		organizationId: m.organizationId,
		descopeUserId: m.descopeUserId,
		userId: m.userId ?? null,
		kind: m.kind ?? "human",
		representedUserId: m.representedUserId ?? null,
		representedUserName: m.representedUserName ?? null,
		tediId: m.tediId ?? null,
		email: m.email,
		name: m.name,
		avatarUrl: m.avatarUrl,
		role: m.role as "owner" | "admin" | "member" | "viewer",
		// Filtered, not raw: the same boundary the guards apply on read, so a row
		// carrying something a tenant admin was never allowed to grant is not
		// reported as authority either.
		customPermissions: Array.isArray(m.customPermissions)
			? (m.customPermissions.filter(
					(entry): entry is OrganizationPermission =>
						typeof entry === "string" && isTenantGrantablePermission(entry),
				) as OrganizationPermission[])
			: null,
		status: m.status as "active" | "invited" | "deactivated" | null,
		invitedAt: m.invitedAt,
		invitedBy: m.invitedBy,
		inviteAcceptedAt: m.inviteAcceptedAt,
		lastActiveAt: m.lastActiveAt,
		createdAt: m.createdAt,
		updatedAt: m.updatedAt,
	};
}
