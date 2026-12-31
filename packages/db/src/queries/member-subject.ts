/**
 * The link between a membership and the subject a person signs in with.
 *
 * A membership names its person by Tedix user id. The subject lives only in
 * `principal_identities`. An installation with its own OIDC provider signs
 * people in with the user id itself, so a person without a Descope identity
 * has that id as their subject.
 */
import {
	and,
	eq,
	getColumns,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { pgTextArray } from "../core-store/pg-sql";
import { organizationMembers } from "../schema-pg/tables/access";

/**
 * The subject other records name this person by: their first active sign-in
 * identity. Pass `<string>` where the query already requires a user.
 */
export function memberSubject<T extends string | null = string | null>(
	userId: SQLWrapper,
): SQL<T> {
	// Nested so Drizzle keeps the outer table name on `userId` in a select list.
	return sql<T>`${sql`coalesce((
		SELECT sign_in.subject FROM principal_identities sign_in
		WHERE sign_in.principal_type = 'user' AND sign_in.principal_id = ${userId}
			AND sign_in.provider = 'descope' AND sign_in.status = 'active'
		ORDER BY sign_in.created_at, sign_in.id LIMIT 1
	), ${userId})`}`;
}

/** The people who sign in with one of `subjects`, a list of (subject) rows. */
const peopleWithSubject = (subjects: SQL) => sql`ARRAY(
	SELECT sign_in.principal_id FROM principal_identities sign_in
	WHERE sign_in.principal_type = 'user' AND sign_in.subject IN (${subjects})
		AND sign_in.provider = 'descope' AND sign_in.status = 'active'
	UNION ALL SELECT own.id FROM (${subjects}) own(id)
	WHERE NOT EXISTS (SELECT 1 FROM principal_identities sign_in
		WHERE sign_in.principal_type = 'user' AND sign_in.principal_id = own.id
			AND sign_in.provider = 'descope' AND sign_in.status = 'active')
)`;

/** Whether `userId` is the person who signs in with `subject`. False without a user. */
export function isMemberSubject(
	userId: SQLWrapper,
	subject: string | null | SQLWrapper,
): SQL<boolean> {
	return sql<boolean>`${userId} = ANY(${peopleWithSubject(sql`SELECT ${subject}::text`)})`;
}

/** Whether `userId` is a person who signs in with one of `subjects`. */
export function isAnyMemberSubject(
	userId: SQLWrapper,
	subjects: readonly string[],
): SQL<boolean> {
	return sql<boolean>`${userId} = ANY(${peopleWithSubject(sql`SELECT unnest(${pgTextArray(subjects)}::text[])`)})`;
}

/** Whether `id` names the person `userId` by user id or by sign-in subject. */
export function isMember(
	userId: SQLWrapper,
	id: string | null | SQLWrapper,
): SQL<boolean> {
	return sql<boolean>`(${userId} = ${id}::text OR ${isMemberSubject(userId, id)})`;
}

/** Correlated membership check for records that name an accountable person. */
export function activeHumanMembership(
	organizationId: string | SQLWrapper,
	userId: string | SQLWrapper,
): SQL<boolean> {
	const match = and(
		eq(organizationMembers.organizationId, organizationId),
		eq(organizationMembers.status, "active"),
		eq(organizationMembers.kind, "human"),
		isMember(organizationMembers.userId, userId),
	);
	return sql<boolean>`exists (select 1 from ${organizationMembers} where ${match})`;
}

/** Adds `descopeUserId` to a relational membership read. */
export const memberSubjectExtra = {
	descopeUserId: (member: { userId: SQLWrapper }) =>
		memberSubject(member.userId),
};

/**
 * A membership with the subject its person signs in with. `descopeUserId` is
 * null until an invited person has signed in.
 */
export const memberWithSubject = {
	...getColumns(organizationMembers),
	descopeUserId: memberSubject(organizationMembers.userId).as("member_subject"),
};
