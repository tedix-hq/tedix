import {
	isAnyMemberSubject,
	isMemberSubject,
	memberSubject,
} from "../member-subject";
import { and, asc, eq, isNotNull, ne, not, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema-pg/tables/access";
import { users } from "../../schema-pg/tables/organizations";
import { tedis } from "../../schema-pg/tables/tedis";

export interface TedixPersonResult {
	principalKind: "user" | "tedi";
	userId: string;
	email: string;
	name: string | null;
}

/** An existing Tedix person by email, from any organization they belong to. */
export async function findTedixPersonByEmail(
	db: DbQueryClient,
	email: string,
): Promise<TedixPersonResult | undefined> {
	const [row] = await db
		.select({
			userId: memberSubject<string>(organizationMembers.userId).as(
				"member_subject",
			),
			email: organizationMembers.email,
			name: organizationMembers.name,
		})
		.from(organizationMembers)
		.where(
			and(
				sql`lower(${organizationMembers.email}) = ${email.trim().toLowerCase()}`,
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				isNotNull(organizationMembers.userId),
			),
		)
		.limit(1);
	return row ? { ...row, principalKind: "user" } : undefined;
}

export async function findWorkspaceTedi(
	db: DbQueryClient,
	params: { organizationId: string; tediId: string },
): Promise<TedixPersonResult | undefined> {
	const [row] = await db
		.select({
			userId: tedis.id,
			name: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`,
			email: sql<string>`''`,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, params.organizationId),
				eq(tedis.id, params.tediId),
				eq(tedis.status, "active"),
			),
		)
		.limit(1);
	return row ? { ...row, principalKind: "tedi" } : undefined;
}

export interface TedixPersonMembershipResult {
	organizationId: string;
	/** The person's Tedix user id in that organization. */
	userId: string;
}

/**
 * The organizations a person is an active member of, with their Tedix user
 * id in each. Per-person settings such as registered devices are kept under
 * that pair.
 */
export async function listTedixPersonMemberships(
	db: DbQueryClient,
	descopeUserId: string,
): Promise<TedixPersonMembershipResult[]> {
	const rows = await db
		.select({
			organizationId: organizationMembers.organizationId,
			userId: organizationMembers.userId,
		})
		.from(organizationMembers)
		.where(
			and(
				isMemberSubject(organizationMembers.userId, descopeUserId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				isNotNull(organizationMembers.userId),
			),
		)
		.limit(20);
	return rows.flatMap((row) =>
		row.userId
			? [{ organizationId: row.organizationId, userId: row.userId }]
			: [],
	);
}

/**
 * The name for places that people from outside may see. A made-up name is part
 * of the person's address, so it stays inside.
 */
export const nameForEveryone = (
	person: { name: string | null; nameMadeUp: boolean | null } | undefined,
): string | undefined =>
	(!person?.nameMadeUp && person?.name?.trim()) || undefined;

/** Display names for people, read from any membership they hold. */
export async function listTedixPeople(
	db: DbQueryClient,
	userIds: readonly string[],
): Promise<(TedixPersonResult & { nameMadeUp: boolean | null })[]> {
	if (!userIds.length) return [];
	const rows = await db
		.select({
			principalKind: sql<"user">`'user'`.as("principal_kind"),
			userId: memberSubject<string>(organizationMembers.userId).as(
				"member_subject",
			),
			email: organizationMembers.email,
			name: organizationMembers.name,
			nameMadeUp: users.nameMadeUp,
		})
		.from(organizationMembers)
		.leftJoin(users, eq(users.id, organizationMembers.userId))
		.where(
			isAnyMemberSubject(organizationMembers.userId, [...new Set(userIds)]),
		);
	const seen = new Map<string, (typeof rows)[number]>();
	for (const row of rows) if (!seen.has(row.userId)) seen.set(row.userId, row);
	return [...seen.values()];
}

/**
 * Active people and tedis in one organization matching a name or email.
 * Always scoped to `organizationId`; `excludeUserId` leaves the caller out.
 */
export async function searchOrganizationPeople(
	db: DbQueryClient,
	params: {
		organizationId: string;
		query: string;
		excludeUserId?: string;
		limit: number;
	},
): Promise<TedixPersonResult[]> {
	// The typed text is matched as written: % and _ are not wildcards.
	const pattern = `%${params.query
		.trim()
		.toLowerCase()
		.replace(/[\\%_]/g, "\\$&")}%`;
	const humans = await db
		.select({
			userId: memberSubject<string>(organizationMembers.userId).as(
				"member_subject",
			),
			email: organizationMembers.email,
			name: organizationMembers.name,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, params.organizationId),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				isNotNull(organizationMembers.userId),
				params.excludeUserId
					? not(
							isMemberSubject(organizationMembers.userId, params.excludeUserId),
						)
					: undefined,
				or(
					sql`lower(${organizationMembers.name}) like ${pattern} escape '\\'`,
					sql`lower(${organizationMembers.email}) like ${pattern} escape '\\'`,
				),
			),
		)
		.orderBy(asc(organizationMembers.name), asc(organizationMembers.email))
		.limit(params.limit);
	const agents = await db
		.select({
			userId: tedis.id,
			email: sql<string>`''`,
			name: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`,
		})
		.from(tedis)
		.where(
			and(
				eq(tedis.organizationId, params.organizationId),
				eq(tedis.status, "active"),
				params.excludeUserId ? ne(tedis.id, params.excludeUserId) : undefined,
				or(
					sql`lower(${tedis.name}) like ${pattern} escape '\\'`,
					sql`lower(${tedis.displayName}) like ${pattern} escape '\\'`,
				),
			),
		)
		.orderBy(asc(tedis.name))
		.limit(params.limit);
	return [
		...humans.map((row) => ({ ...row, principalKind: "user" as const })),
		...agents.map((row) => ({ ...row, principalKind: "tedi" as const })),
	]
		.sort((a, b) => (a.name ?? a.email).localeCompare(b.name ?? b.email))
		.slice(0, params.limit);
}

export interface OrganizationMemberRoleResult {
	userId: string;
	role: "owner" | "admin" | "member" | "viewer";
}

/** Active human members of the workspace's organization among `userIds`. */
export async function listOsWorkspaceOrganizationMemberRoles(
	db: DbQueryClient,
	params: { organizationId: string; userIds: readonly string[] },
): Promise<OrganizationMemberRoleResult[]> {
	if (!params.userIds.length) return [];
	return db
		.select({
			userId: memberSubject<string>(organizationMembers.userId).as(
				"member_subject",
			),
			role: organizationMembers.role,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, params.organizationId),
				isAnyMemberSubject(organizationMembers.userId, [
					...new Set(params.userIds),
				]),
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
			),
		);
}
