/**
 * Who hears about a credit notice: an organization's active human owners and
 * admins with a usable email, one entry per user.
 */

import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { organizationMembers } from "../../schema-pg/tables/access";
import { pgTextArray } from "../../core-store/pg-sql";

const ADMIN_ROLES = ["owner", "admin"] as const;

export type CreditNoticeRecipient = { userId: string; email: string };

/** Active owners and admins of `organizationIds`, ordered per organization. */
export function adminMembersQuery(
	db: DbQueryClient,
	organizationIds: string[],
) {
	return db
		.select({
			organizationId: organizationMembers.organizationId,
			userId: organizationMembers.userId,
			email: organizationMembers.email,
		})
		.from(organizationMembers)
		.where(
			and(
				sql`${organizationMembers.organizationId} = ANY(${pgTextArray(organizationIds)}::text[])`,
				eq(organizationMembers.status, "active"),
				eq(organizationMembers.kind, "human"),
				inArray(organizationMembers.role, [...ADMIN_ROLES]),
				isNotNull(organizationMembers.userId),
			),
		)
		.orderBy(
			asc(organizationMembers.organizationId),
			asc(organizationMembers.id),
		);
}

/** One recipient per user with a usable email, keyed by organization. */
export function groupAdminRecipients(
	rows: Array<{ organizationId: string; userId: string | null; email: string }>,
): Map<string, CreditNoticeRecipient[]> {
	const byOrganization = new Map<string, CreditNoticeRecipient[]>();
	const seen = new Set<string>();
	for (const row of rows) {
		const email = row.email.trim();
		const key = `${row.organizationId}\u0000${row.userId}`;
		if (!row.userId || !email || seen.has(key)) continue;
		seen.add(key);
		const recipients = byOrganization.get(row.organizationId) ?? [];
		recipients.push({ userId: row.userId, email });
		byOrganization.set(row.organizationId, recipients);
	}
	return byOrganization;
}

/** Active people who can manage billing: owners and admins, one per user. */
export async function listCreditNoticeRecipients(
	db: DbQueryClient,
	organizationId: string,
): Promise<CreditNoticeRecipient[]> {
	const rows = await adminMembersQuery(db, [organizationId]);
	return groupAdminRecipients(rows).get(organizationId) ?? [];
}

/** Active owners and admins who can receive an Inbox card. */
export async function listNoticeAdminUserIds(
	db: DbQueryClient,
	organizationId: string,
): Promise<string[]> {
	const rows = await adminMembersQuery(db, [organizationId]);
	return [...new Set(rows.flatMap(({ userId }) => (userId ? [userId] : [])))];
}
