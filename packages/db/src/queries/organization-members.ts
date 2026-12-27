/**
 * Organization Member Query Helpers
 * Database queries for team membership and RBAC
 *
 * Members link to canonical users via userId. Descope subjects remain on the
 * adapter edge for invitations and migration fallback.
 */
import { organizationMembers } from "../schema-pg/core";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import type { OrganizationPermission } from "@tedix/api-contract/schemas/user-settings";
import { and, eq, isNull, like, sql } from "drizzle-orm";
import type {
	MemberRole,
	NewOrganizationMember,
	OrganizationMember,
} from "../schema/organization-members";
import { getMemberById } from "./member-reads";

// ============================================================================
// Write Operations
// ============================================================================

/**
 * Add a member to an organization
 *
 * @param db - Database client
 * @param data - Member data
 */
export async function addMember(
	db: DbClient,
	data: Omit<NewOrganizationMember, "id" | "createdAt" | "updatedAt">,
): Promise<OrganizationMember> {
	const id = crypto.randomUUID();
	const now = new Date().toISOString();

	await db.insert(organizationMembers).values({
		...data,
		id,
		email: data.email.toLowerCase(),
		createdAt: now,
		updatedAt: now,
	});

	const created = await getMemberById(db, id);
	if (!created) {
		throw new Error(`Failed to add member: ${id}`);
	}
	return created;
}

export class AlreadyActiveMemberError extends Error {
	constructor(email: string) {
		super(`User ${email} is already a member of this organization`);
		this.name = "AlreadyActiveMemberError";
	}
}

/**
 * Invite a member to an organization
 * Creates a pending membership that becomes active when user accepts
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param email - Email to invite
 * @param role - Role to assign
 * @param invitedBy - Initiating principal id
 */
export async function inviteMember(
	db: DbClient,
	organizationId: string,
	email: string,
	role: MemberRole = "member",
	invitedBy?: string,
): Promise<OrganizationMember> {
	const id = crypto.randomUUID();
	const now = new Date().toISOString();

	// Check if already invited/member
	const existingRows = await db
		.select()
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.email, email.toLowerCase()),
			),
		)
		.limit(1);
	const existing = existingRows[0];
	if (existing) {
		if (existing.status === "active") {
			throw new AlreadyActiveMemberError(email);
		}
		// Re-send invite for deactivated/invited users
		return updateMember(db, existing.id, {
			status: "invited",
			role,
			invitedAt: now,
			invitedBy,
		});
	}

	await db.insert(organizationMembers).values({
		id,
		organizationId,
		// `descope_user_id` is still NOT NULL and unique per organization while
		// the invitation is pending. An empty string made every pending invite
		// claim the same identity, so the second invite failed with a D1 unique
		// constraint before its email could be sent. Keep the pre-acceptance
		// placeholder unique and replace it with the verified Descope subject in
		// `acceptInvite`.
		descopeUserId: `pending:${id}`,
		email: email.toLowerCase(),
		role,
		status: "invited",
		invitedAt: now,
		invitedBy,
		createdAt: now,
		updatedAt: now,
	});

	const created = await getMemberById(db, id);
	if (!created) {
		throw new Error(`Failed to invite member: ${id}`);
	}
	return created;
}

/**
 * Accept an invitation
 * Links the canonical user and Descope subject, and activates membership
 *
 * @param db - Database client
 * @param memberId - Member ID
 * @param descopeUserId - Descope user ID of accepting user
 * @param userId - Canonical user ID of accepting user
 * @param userInfo - Additional user info to denormalize
 */
export async function acceptInvite(
	db: DbClient,
	memberId: string,
	descopeUserId: string,
	userId: string,
	userInfo?: { name?: string; avatarUrl?: string },
): Promise<OrganizationMember> {
	const now = new Date().toISOString();

	await db
		.update(organizationMembers)
		.set({
			userId,
			descopeUserId,
			status: "active",
			inviteAcceptedAt: now,
			lastActiveAt: now,
			...(userInfo?.name && { name: userInfo.name }),
			...(userInfo?.avatarUrl && { avatarUrl: userInfo.avatarUrl }),
			updatedAt: now,
		})
		.where(eq(organizationMembers.id, memberId));

	const updated = await getMemberById(db, memberId);
	if (!updated) {
		throw new Error(`Member not found: ${memberId}`);
	}
	return updated;
}

/**
 * Accept invitations addressed to a person who signed in without the link.
 *
 * A pending row carries a placeholder subject and no user id, so only its email
 * can match it. Pass an email the identity provider has verified. The invited
 * role stays. An organization the person already belongs to keeps that
 * membership, and its leftover invitation is removed.
 *
 * @param db - Database client
 * @param input - The signed-in person; `organizationId` limits this to one organization
 * @returns The memberships this call activated
 */
export async function acceptPendingInvitations(
	db: DbClient,
	input: {
		userId: string;
		descopeUserId: string;
		email: string;
		name?: string | null;
		organizationId?: string;
	},
): Promise<OrganizationMember[]> {
	const now = new Date().toISOString();
	const addressedToPerson = and(
		eq(organizationMembers.email, input.email.trim().toLowerCase()),
		eq(organizationMembers.status, "invited"),
		input.organizationId
			? eq(organizationMembers.organizationId, input.organizationId)
			: undefined,
	);
	const personInSameOrganization = sql`SELECT 1 FROM organization_members AS person WHERE person.organization_id = ${organizationMembers.organizationId} AND person.id <> ${organizationMembers.id} AND (person.user_id = ${input.userId} OR person.descope_user_id = ${input.descopeUserId})`;
	// Two invitations sent at once can leave two pending rows for one address.
	const isNewestInvitation = sql`NOT EXISTS (SELECT 1 FROM organization_members AS newer WHERE newer.organization_id = ${organizationMembers.organizationId} AND newer.email = ${organizationMembers.email} AND newer.status = 'invited' AND (COALESCE(newer.invited_at, ''), newer.id) > (COALESCE(${organizationMembers.invitedAt}, ''), ${organizationMembers.id}))`;

	const [accepted] = await db.batch([
		db
			.update(organizationMembers)
			.set({
				userId: input.userId,
				descopeUserId: input.descopeUserId,
				status: "active",
				inviteAcceptedAt: now,
				lastActiveAt: now,
				...(input.name && { name: input.name }),
				updatedAt: now,
			})
			.where(
				and(
					addressedToPerson,
					isNewestInvitation,
					sql`NOT EXISTS (${personInSameOrganization})`,
				),
			)
			.returning(),
		db
			.delete(organizationMembers)
			.where(
				and(
					addressedToPerson,
					isNull(organizationMembers.userId),
					like(organizationMembers.descopeUserId, "pending:%"),
					sql`EXISTS (${personInSameOrganization} AND person.status = 'active')`,
				),
			),
	]);
	return accepted;
}

/**
 * Update a member
 *
 * @param db - Database client
 * @param id - Member ID
 * @param data - Fields to update
 */
export async function updateMember(
	db: DbClient,
	id: string,
	data: Partial<Omit<NewOrganizationMember, "id" | "createdAt">>,
): Promise<OrganizationMember> {
	const now = new Date().toISOString();

	await db
		.update(organizationMembers)
		.set({
			...data,
			...(data.email && { email: data.email.toLowerCase() }),
			updatedAt: now,
		})
		.where(eq(organizationMembers.id, id));

	const updated = await getMemberById(db, id);
	if (!updated) {
		throw new Error(`Member not found: ${id}`);
	}
	return updated;
}

/**
 * Update member role, refusing to demote the last active owner.
 * Returns undefined when the guarded UPDATE changes no row.
 *
 * @param db - Database client
 * @param organizationId - Organization ID
 * @param id - Member ID
 * @param role - New role
 */
export async function updateMemberRole(
	db: DbQueryClient,
	organizationId: string,
	id: string,
	role: MemberRole,
): Promise<OrganizationMember | undefined> {
	const activeOwners = db
		.select({ count: sql<number>`count(*)` })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.role, "owner"),
				eq(organizationMembers.status, "active"),
			),
		);

	const [updated] = await db
		.update(organizationMembers)
		.set({ role, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(organizationMembers.id, id),
				eq(organizationMembers.organizationId, organizationId),
				role === "owner"
					? undefined
					: sql`(${organizationMembers.role} <> 'owner' OR (${activeOwners}) > 1)`,
			),
		)
		.returning();
	return updated;
}

/**
 * Replace a member's additive permission overrides.
 *
 * Stores the canonical vocabulary (`OrganizationPermission[]`), which is what
 * the column has always been typed as. Persistence does not police the values:
 * the API bounds them to `TENANT_GRANTABLE_PERMISSIONS` on write AND filters
 * them again on read, so a row written by any other path cannot become
 * authority.
 *
 * @param db - Database client
 * @param id - Member ID
 * @param permissions - Complete desired override list; empty clears them
 */
export async function setMemberPermissions(
	db: DbClient,
	id: string,
	permissions: OrganizationPermission[],
): Promise<OrganizationMember> {
	return updateMember(db, id, {
		customPermissions: permissions.length > 0 ? permissions : null,
	});
}

/**
 * Remove a member (hard delete)
 * Use deactivateMember for soft-delete
 *
 * @param db - Database client
 * @param id - Member ID
 */
export async function removeMember(db: DbClient, id: string): Promise<void> {
	await db.delete(organizationMembers).where(eq(organizationMembers.id, id));
}
