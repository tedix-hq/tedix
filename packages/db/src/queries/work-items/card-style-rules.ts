import { isMember, memberSubject } from "../member-subject";
import { jsonRead } from "../../core-store/pg-sql";
import { organizationMembers } from "../../schema-pg/tables/access";
import { learningImprovementProposals } from "../../schema-pg/tables/evaluations";
import { memoryFacts } from "../../schema-pg/tables/memory";
import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

export async function resolveCardStyleOwner(
	db: DbQueryClient,
	orgId: string,
	personId: string,
) {
	const rows = await db
		.select({
			subject: memberSubject(organizationMembers.userId).as("member_subject"),
			userId: organizationMembers.userId,
		})
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, orgId),
				eq(organizationMembers.status, "active"),
				isMember(organizationMembers.userId, personId),
			),
		)
		.limit(2);
	if (rows.length > 1) throw new Error("Personal style owner is ambiguous");
	return rows[0]?.subject ?? rows[0]?.userId ?? personId;
}
/** The active member's Tedix user id, which keys their own OS preferences. */
export async function resolveCardReaderUserId(
	db: DbQueryClient,
	orgId: string,
	personId: string,
) {
	const rows = await db
		.select({ userId: organizationMembers.userId })
		.from(organizationMembers)
		.where(
			and(
				eq(organizationMembers.organizationId, orgId),
				eq(organizationMembers.status, "active"),
				isMember(organizationMembers.userId, personId),
			),
		)
		.limit(2);
	return rows.length === 1 ? (rows[0]!.userId ?? null) : null;
}

function scope(db: DbQueryClient, orgId: string, ownerUserId: string) {
	return and(
		eq(memoryFacts.organizationId, orgId),
		eq(memoryFacts.visibility, "private"),
		sql`${jsonRead(memoryFacts.metadata, ["cardStyle", "version"], "number")}=1`,
		sql`${jsonRead(memoryFacts.metadata, ["learningFeed", "ownerUserId"])}=${ownerUserId}`,
	);
}
export async function listPersonalCardStyleRules(
	db: DbQueryClient,
	orgId: string,
	ownerUserId: string,
) {
	return db
		.select()
		.from(memoryFacts)
		.where(
			and(
				scope(db, orgId, ownerUserId),
				isNull(memoryFacts.archivedAt),
				eq(memoryFacts.reviewStatus, "confirmed"),
				eq(memoryFacts.usePolicy, "can_use_as_instruction"),
			),
		)
		.orderBy(desc(memoryFacts.updatedAt))
		.limit(50);
}
export async function getPersonalCardStyleRule(
	db: DbQueryClient,
	orgId: string,
	ownerUserId: string,
	id: string,
) {
	const [row] = await db
		.select()
		.from(memoryFacts)
		.where(and(scope(db, orgId, ownerUserId), eq(memoryFacts.id, id)))
		.limit(1);
	return row ?? null;
}
export async function reviewPersonalCardStyleRule(
	db: DbQueryClient,
	orgId: string,
	ownerUserId: string,
	id: string,
	keep: boolean,
) {
	const now = new Date().toISOString();
	const [row] = await db
		.update(memoryFacts)
		.set({
			reviewStatus: keep ? "confirmed" : "rejected",
			usePolicy: keep ? "can_use_as_instruction" : "can_use_as_evidence",
			archivedAt: keep ? null : now,
			updatedAt: now,
			lastVerifiedAt: now,
		})
		.where(
			and(
				scope(db, orgId, ownerUserId),
				eq(memoryFacts.id, id),
				isNull(memoryFacts.archivedAt),
			),
		)
		.returning();
	return row ?? null;
}

export async function getPersonalCardStyleProposal(
	db: DbQueryClient,
	orgId: string,
	ownerUserId: string,
	eventId: string,
) {
	const [row] = await db
		.select()
		.from(learningImprovementProposals)
		.where(
			and(
				eq(learningImprovementProposals.organizationId, orgId),
				eq(learningImprovementProposals.scopeKind, "personal"),
				eq(learningImprovementProposals.scopeId, ownerUserId),
				eq(learningImprovementProposals.subjectKind, "directive"),
				eq(learningImprovementProposals.subjectId, eventId),
			),
		)
		.limit(1);
	return row ?? null;
}
