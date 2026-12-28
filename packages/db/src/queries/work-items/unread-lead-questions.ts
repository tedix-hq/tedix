import { and, eq, inArray, ne, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workDue } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { checkPrerequisiteSubject } from "@tedix/api-contract/utils/request-outlives-work";
import { chunkForBoundParams } from "../../utils/batch";
import type { WorkDueRow } from "../work-due";

export async function markLeadQuestionsRead(
	db: DbQueryClient,
	orgId: string,
	agentId: string,
	ids: string[],
) {
	for (const chunk of chunkForBoundParams(ids, 50)) {
		await db.delete(workDue).where(
			and(
				eq(workDue.orgId, orgId),
				eq(workDue.kind, "unread-lead-question"),
				inArray(workDue.objectId, chunk),
				sql`EXISTS (SELECT FROM ${workInteractions} q
			WHERE q.org_id = ${workDue.orgId} AND q.id = ${workDue.objectId}
			AND q.target_type = 'external_agent' AND q.target_id = ${agentId}
			AND q.status = 'open' AND q.created_at::timestamptz + interval '1 hour' > now())`,
			),
		);
	}
}

/** What a Check lacks stays with the lead agent: a person does not verify Work. */
export async function returnUnreadLeadQuestions(
	db: DbQueryClient,
	rows: WorkDueRow[],
) {
	const q = workInteractions;
	const statements = rows.map((row) =>
		db
			.update(q)
			.set({
				targetType: "user",
				targetId: sql`lead_question_owner(${q})`,
				version: sql`${q.version} + 1`,
				metadata: sql`${q.metadata} || jsonb_build_object('returnedFromLead', ${q.targetId})`,
			})
			.where(
				and(
					eq(q.orgId, row.orgId),
					eq(q.id, row.objectId),
					eq(q.status, "open"),
					eq(q.targetType, "external_agent"),
					ne(q.subject, checkPrerequisiteSubject),
					sql`lead_question_owner(${q}) IS NOT NULL AND ${q.createdAt}::timestamptz + interval '1 hour' <= now()
			AND (${q.expiresAt} IS NULL OR ${q.expiresAt}::timestamptz > now())
			AND EXISTS (SELECT FROM ${workDue} d WHERE d.org_id = ${q.orgId} AND d.object_id = ${q.id}
			AND d.kind = 'unread-lead-question' AND d.lease_until = ${row.leaseUntil} AND d.due_at = ${row.dueAt})`,
				),
			)
			.returning({ id: q.id }),
	);
	const [first, ...rest] = statements;
	return first ? (await db.batch([first, ...rest])).flat().length : 0;
}
