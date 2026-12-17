import { readIdentityRoutingValue } from "../identity-routing-cache";
import { normalizeStoredJsonText } from "../utils/json";
import { coreTable } from "../core-store/client";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import { organizations as d1Organizations } from "../schema/organizations";
import { tedis as d1Tedis } from "../schema/tedis";
import { chunkForBoundParams } from "../utils/batch";
import { jsonRead } from "../core-store/dialect";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import type { OrganizationMember } from "../schema/organization-members";

// ============================================================================
// Read Operations
// ============================================================================

/**
 * Get member by ID
 *
 * @param db - Database client
 * @param id - Member ID
 */
export async function getMemberById(
	db: DbClient,
	id: string,
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({ where: { id } });
}

export async function getMemberByIdForOrganization(
	db: DbClient,
	input: { organizationId: string; memberId: string },
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({
		where: { id: input.memberId, organizationId: input.organizationId },
	});
}

/**
 * Get member by organization and Descope user ID
 * Primary lookup for checking user membership
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param descopeUserId - Descope user ID
 */
export async function getMemberByUserId(
	db: DbClient,
	organizationId: string,
	descopeUserId: string,
): Promise<OrganizationMember | undefined> {
	return readIdentityRoutingValue(
		db,
		["member-subject", organizationId, descopeUserId],
		async () => {
			return db.query.organizationMembers.findFirst({
				where: { organizationId, descopeUserId },
			});
		},
	);
}

/** Minimal live membership check for resource-bound app actions. */
export async function getMemberAccessByUserId(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const rows = await db
		.select({
			role: organizationMembers.role,
			status: organizationMembers.status,
			userId: organizationMembers.userId,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.descopeUserId, descopeUserId),
			),
		)
		.limit(1);
	return rows[0];
}

/** A member's display name, when they have one. */
export async function getMemberNameByUserId(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
): Promise<string | null> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const rows = await db
		.select({ name: organizationMembers.name })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.descopeUserId, descopeUserId),
			),
		)
		.limit(1);
	return rows[0]?.name?.trim() || null;
}

/**
 * Active member of an organization by normalized email. Used by inbound email
 * sender trust: a verified member address is a trusted correspondent.
 */
export async function getActiveMemberByEmail(
	db: DbClient,
	organizationId: string,
	email: string,
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({
		where: {
			organizationId,
			email: email.trim().toLowerCase(),
			status: "active",
		},
	});
}

/**
 * One statement for a user's memberships in a bounded set of Descope tenants:
 * non-retired organizations joined to that user's member rows. Callers decide
 * which statuses grant access. Replaces a per-tenant org-then-member lookup on
 * the live MCP grant path. `inboundClientPolicyJson` is the organization's
 * stored inbound OAuth client policy as JSON text with sorted keys, unvalidated.
 */
export async function getMembershipsByDescopeTenants(
	db: DbClient,
	descopeTenantIds: string[],
	descopeUserId: string,
): Promise<
	Array<{
		organizationId: string;
		descopeTenantId: string;
		status: OrganizationMember["status"];
		inboundClientPolicyJson: string | null;
	}>
> {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const organizations = coreTable(db, d1Organizations);
	const tenantIds = [...new Set(descopeTenantIds)];
	if (tenantIds.length === 0) return [];
	const rows: Array<{
		organizationId: string;
		descopeTenantId: string | null;
		status: OrganizationMember["status"];
		inboundClientPolicyJson: string | null;
	}> = [];
	// D1 caps bound parameters at 100 per statement.
	for (const chunk of chunkForBoundParams(tenantIds, 50)) {
		rows.push(
			...(await db
				.select({
					organizationId: organizations.id,
					descopeTenantId: organizations.descopeTenantId,
					status: organizationMembers.status,
					inboundClientPolicyJson: sql<
						string | null
					>`${jsonRead(db, organizations.metadata, ["mcpInboundClientPolicy"])}`,
				})
				.from(organizations)
				.innerJoin(
					organizationMembers,
					and(
						eq(organizationMembers.organizationId, organizations.id),
						eq(organizationMembers.descopeUserId, descopeUserId),
					),
				)
				.where(
					and(
						inArray(organizations.descopeTenantId, chunk),
						isNull(jsonRead(db, organizations.metadata, ["retiredAt"])),
					),
				)),
		);
	}
	return rows.flatMap(({ descopeTenantId, ...row }) =>
		descopeTenantId
			? [
					{
						...row,
						descopeTenantId,
						inboundClientPolicyJson: normalizeStoredJsonText(
							row.inboundClientPolicyJson,
						),
					},
				]
			: [],
	);
}

/** Resolve membership by the stable Tedix user id, independent of provider. */
export async function getMemberByCanonicalUserId(
	db: DbClient,
	organizationId: string,
	userId: string,
): Promise<OrganizationMember | undefined> {
	return readIdentityRoutingValue(
		db,
		["member-user", organizationId, userId],
		async () => {
			return db.query.organizationMembers.findFirst({
				where: { organizationId, userId },
			});
		},
	);
}

/** Names are resolved inside the same organization, including off-page people. */
export async function listMemberRepresentatives(
	db: DbClient,
	organizationId: string,
	userIds: string[],
) {
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const rows: { userId: string | null; name: string | null; email: string }[] =
		[];
	for (const ids of chunkForBoundParams([...new Set(userIds)], 50)) {
		rows.push(
			...(await db
				.select({
					userId: organizationMembers.userId,
					name: organizationMembers.name,
					email: organizationMembers.email,
				})
				.from(organizationMembers)
				.where(
					and(
						eq(organizationMembers.organizationId, organizationId),
						eq(organizationMembers.status, "active"),
						eq(organizationMembers.kind, "human"),
						inArray(organizationMembers.userId, ids),
					),
				)),
		);
	}
	return rows;
}

/**
 * Live tedis behind member rows, keyed by the shared Descope subject. A
 * first-party tedi signs in as its own Descope user, so its membership row and
 * its tedi row carry the same subject; that link is data, never a name match.
 */
export async function listTedisByMemberDescopeUserIds(
	db: DbClient,
	organizationId: string,
	descopeUserIds: string[],
): Promise<
	Array<{ descopeUserId: string | null; tediId: string; avatar: string | null }>
> {
	const tedis = coreTable(db, d1Tedis);
	const rows: Array<{
		descopeUserId: string | null;
		tediId: string;
		avatar: string | null;
	}> = [];
	for (const ids of chunkForBoundParams([...new Set(descopeUserIds)], 50)) {
		rows.push(
			...(await db
				.select({
					descopeUserId: tedis.descopeUserId,
					tediId: tedis.id,
					avatar: tedis.avatar,
				})
				.from(tedis)
				.where(
					and(
						eq(tedis.organizationId, organizationId),
						isNull(tedis.retiredAt),
						inArray(tedis.descopeUserId, ids),
					),
				)),
		);
	}
	return rows;
}
