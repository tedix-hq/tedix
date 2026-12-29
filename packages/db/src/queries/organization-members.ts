/**
 * Organization Member Query Helpers
 * Database queries for team membership and RBAC
 *
 * Members link to canonical users via userId, which stays empty until an
 * invited person signs in. Sign-in subjects live in principal_identities.
 */
import { memberWithSubject } from "./member-subject";
import { organizationMembers, organizations } from "../schema-pg/tables/access";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { memberName } from "./users";
import type { OrganizationPermission } from "@tedix/api-contract/schemas/user-settings";
import { and, eq, isNull, lt, or, sql } from "drizzle-orm";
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
		name: memberName(data),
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
		.select(memberWithSubject)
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
		// A former member can return only after a new invitation.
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

/** How stale a member's last-active time may get before it is written again. */
export const MEMBER_ACTIVITY_INTERVAL_MS = 60 * 60 * 1000;

/**
 * Record that a signed-in member used Tedix, at most once per interval. Leaves
 * `updatedAt` alone, so the write does not flush the sign-in caches.
 */
export async function recordMemberActivity(
	db: DbQueryClient,
	memberId: string,
	now = new Date(),
): Promise<void> {
	const cutoff = new Date(now.getTime() - MEMBER_ACTIVITY_INTERVAL_MS);
	await db
		.update(organizationMembers)
		.set({ lastActiveAt: now.toISOString() })
		.where(
			and(
				eq(organizationMembers.id, memberId),
				or(
					isNull(organizationMembers.lastActiveAt),
					lt(organizationMembers.lastActiveAt, cutoff.toISOString()),
				),
			),
		);
}

/**
 * Accept an invitation
 * Links the canonical user and activates the membership
 *
 * @param db - Database client
 * @param memberId - Member ID
 * @param userId - Canonical user ID of accepting user
 * @param userInfo - Additional user info to denormalize
 */
export async function acceptInvite(
	db: DbClient,
	memberId: string,
	userId: string,
	userInfo?: { name?: string; avatarUrl?: string },
): Promise<OrganizationMember> {
	const now = new Date().toISOString();

	await db
		.update(organizationMembers)
		.set({
			userId,
			status: "active",
			inviteAcceptedAt: now,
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
 * A pending row has no user id, so only its email can match it. Pass an email the identity provider has verified. The invited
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
	const personInSameOrganization = sql`SELECT 1 FROM organization_members AS person WHERE person.organization_id = ${organizationMembers.organizationId} AND person.id <> ${organizationMembers.id} AND person.user_id = ${input.userId}`;
	// Two invitations sent at once can leave two pending rows for one address.
	const isNewestInvitation = sql`NOT EXISTS (SELECT 1 FROM organization_members AS newer WHERE newer.organization_id = ${organizationMembers.organizationId} AND newer.email = ${organizationMembers.email} AND newer.status = 'invited' AND (COALESCE(newer.invited_at, ''), newer.id) > (COALESCE(${organizationMembers.invitedAt}, ''), ${organizationMembers.id}))`;

	const [accepted] = await db.batch([
		db
			.update(organizationMembers)
			.set({
				userId: input.userId,
				status: "active",
				inviteAcceptedAt: now,
				name: memberName(input),
				updatedAt: now,
			})
			.where(
				and(
					addressedToPerson,
					isNewestInvitation,
					sql`NOT EXISTS (${personInSameOrganization})`,
				),
			)
			.returning(memberWithSubject),
		db
			.delete(organizationMembers)
			.where(
				and(
					addressedToPerson,
					isNull(organizationMembers.userId),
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
	const update = db
		.update(organizationMembers)
		.set({ role, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(organizationMembers.id, id),
				eq(organizationMembers.organizationId, organizationId),
				role === "owner" ? undefined : canReduceOwners(db, organizationId),
			),
		)
		.returning(memberWithSubject);
	if (role === "owner") return (await update)[0];
	const [, updated] = await db.batch([
		lockOwnerChanges(db, organizationId),
		update,
	]);
	return updated[0];
}

function activeOwnersCondition(organizationId: string) {
	return and(
		eq(organizationMembers.organizationId, organizationId),
		eq(organizationMembers.role, "owner"),
		eq(organizationMembers.status, "active"),
	);
}

export function countActiveOrganizationOwners(
	db: DbQueryClient,
	organizationId: string,
) {
	return db.$count(organizationMembers, activeOwnersCondition(organizationId));
}

function canReduceOwners(db: DbQueryClient, organizationId: string) {
	const activeOwners = countActiveOrganizationOwners(db, organizationId);
	return sql`(${organizationMembers.role} <> 'owner' OR (${activeOwners}) > 1)`;
}

// Serialize departures with each other and with owner demotions. The second
// statement in the batch counts owners after acquiring the organization lock.
function lockOwnerChanges(db: DbQueryClient, organizationId: string) {
	const lock = db
		.select({ id: organizations.id })
		.from(organizations)
		.where(eq(organizations.id, organizationId));
	return (
		lock as typeof lock & { for(strength: "no key update"): typeof lock }
	).for("no key update");
}

export async function leaveOrganizationMembership(
	db: DbQueryClient,
	input: { organizationId: string; memberId: string; userId: string },
) {
	const { organizationId, memberId, userId } = input;
	const [, updated] = await db.batch([
		lockOwnerChanges(db, organizationId),
		db
			.update(organizationMembers)
			.set({
				status: "left",
				customPermissions: null,
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(organizationMembers.id, memberId),
					eq(organizationMembers.organizationId, organizationId),
					eq(organizationMembers.userId, userId),
					eq(organizationMembers.kind, "human"),
					eq(organizationMembers.status, "active"),
					canReduceOwners(db, organizationId),
				),
			)
			.returning({ id: organizationMembers.id }),
	]);
	return updated.length > 0;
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
