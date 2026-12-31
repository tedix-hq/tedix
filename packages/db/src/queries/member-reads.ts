import {
	activeHumanMembership,
	isAnyMemberSubject,
	isMemberSubject,
	memberSubject,
	memberSubjectExtra,
} from "./member-subject";
import { organizationMembers } from "../schema-pg/tables/access";
import { principalIdentities } from "../schema-pg/tables/organizations";
import { tedis } from "../schema-pg/tables/tedis";
import type { DbClient } from "../client";
import type { DbQueryClient } from "../query-client";
import { anyIds, pgTextArray } from "../core-store/pg-sql";
import { and, eq, or, sql, isNull } from "drizzle-orm";
import type { OrganizationMember } from "../schema/organization-members";

export async function hasActiveHumanMembership(
	db: DbQueryClient,
	organizationId: string,
	userId: string,
): Promise<boolean> {
	const [row] = await db
		.select({ active: activeHumanMembership(organizationId, userId) })
		.from(sql`(select 1) as membership_check`);
	return row?.active === true;
}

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
	return db.query.organizationMembers.findFirst({
		where: { id },
		extras: memberSubjectExtra,
	});
}

export async function getMemberByIdForOrganization(
	db: DbClient,
	input: { organizationId: string; memberId: string },
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({
		where: { id: input.memberId, organizationId: input.organizationId },
		extras: memberSubjectExtra,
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
	return db.query.organizationMembers.findFirst({
		where: {
			organizationId,
			RAW: (member) => isMemberSubject(member.userId, descopeUserId),
		},
		extras: memberSubjectExtra,
	});
}

/** Minimal live membership check for resource-bound app actions. */
export async function getMemberAccessByUserId(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
) {
	const rows = await db
		.select({
			role: organizationMembers.role,
			status: organizationMembers.status,
			kind: organizationMembers.kind,
			userId: organizationMembers.userId,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				isMemberSubject(organizationMembers.userId, descopeUserId),
			),
		)
		.limit(1);
	return rows[0];
}

/** Whether a sign-in is an active human member of some organization and an agent seat in none. */
export async function isActiveHumanMemberAnywhere(
	db: DbQueryClient,
	input: { descopeUserId: string; userId?: string },
): Promise<boolean> {
	const rows = await db
		.select({
			status: organizationMembers.status,
			kind: organizationMembers.kind,
		})
		.from(organizationMembers)
		.where(
			or(
				isMemberSubject(organizationMembers.userId, input.descopeUserId),
				input.userId ? eq(organizationMembers.userId, input.userId) : undefined,
			),
		);
	return (
		rows.some((row) => row.kind === "human" && row.status === "active") &&
		!rows.some((row) => row.kind === "browser_agent")
	);
}

/** A member's display name, when they have one. */
export async function getMemberNameByUserId(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
): Promise<string | null> {
	const rows = await db
		.select({ name: organizationMembers.name })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				isMemberSubject(organizationMembers.userId, descopeUserId),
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
		extras: memberSubjectExtra,
	});
}

/** Whether any organization has an unaccepted invitation for this email. */
export async function hasPendingInvitation(
	db: DbQueryClient,
	email: string,
): Promise<boolean> {
	const rows = await db
		.select({ id: organizationMembers.id })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.email, email.trim().toLowerCase()),
				eq(organizationMembers.status, "invited"),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** Resolve membership by the stable Tedix user id, independent of provider. */
export async function getMemberByCanonicalUserId(
	db: DbClient,
	organizationId: string,
	userId: string,
): Promise<OrganizationMember | undefined> {
	return db.query.organizationMembers.findFirst({
		where: { organizationId, userId },
		extras: memberSubjectExtra,
	});
}

/**
 * The member each id names, in one read. An id is a sign-in subject or a Tedix
 * user id; when it fits two members, the one who signs in with it wins.
 */
export async function getMembersByAnyUserId(
	db: DbQueryClient,
	organizationId: string,
	ids: readonly string[],
) {
	if (!ids.length) return new Map<string, never>();
	const rows = await db
		.select({
			id: organizationMembers.id,
			status: organizationMembers.status,
			userId: organizationMembers.userId,
			name: organizationMembers.name,
			email: organizationMembers.email,
			descopeUserId: memberSubject(organizationMembers.userId).as(
				"member_subject",
			),
			kind: organizationMembers.kind,
			// Any active identity can match, not only the first one named above.
			signInSubject: principalIdentities.subject,
		})
		.from(organizationMembers)
		.leftJoin(
			principalIdentities,
			and(
				eq(principalIdentities.principalType, "user"),
				eq(principalIdentities.principalId, organizationMembers.userId),
				eq(principalIdentities.provider, "descope"),
				eq(principalIdentities.status, "active"),
			),
		)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				or(
					anyIds(organizationMembers.userId, ids),
					isAnyMemberSubject(organizationMembers.userId, ids),
				),
			),
		);
	const bySubject = new Map(
		rows.map((row) => [row.signInSubject ?? row.userId, row]),
	);
	const byUserId = new Map(rows.map((row) => [row.userId, row]));
	return new Map(
		ids.flatMap((id) => {
			const member = bySubject.get(id) ?? byUserId.get(id);
			return member ? [[id, member] as const] : [];
		}),
	);
}

/** Every active person of an organization, with the id they sign in with. */
export async function listActiveMemberSubjects(
	db: DbQueryClient,
	organizationId: string,
): Promise<{ userId: string; subject: string }[]> {
	const rows = await db
		.select({
			userId: organizationMembers.userId,
			subject: memberSubject(organizationMembers.userId).as("member_subject"),
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, organizationId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
			),
		)
		.limit(5_000);
	return rows.flatMap(({ userId, subject }) =>
		userId ? [{ userId, subject: subject ?? userId }] : [],
	);
}

/** Names are resolved inside the same organization, including off-page people. */
export async function listMemberRepresentatives(
	db: DbClient,
	organizationId: string,
	userIds: string[],
) {
	return db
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
				sql`${organizationMembers.userId} = ANY(${pgTextArray(userIds)}::text[])`,
			),
		);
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
	return db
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
				sql`${tedis.descopeUserId} = ANY(${pgTextArray(descopeUserIds)}::text[])`,
			),
		);
}
