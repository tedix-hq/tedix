import { booleanValue, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { workItemComments, workItems } from "../../schema-pg/core";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

/**
 * Unclassified notes remain facts; exempt are the asking agent's declared
 * progress and the record of a person's own card answer.
 */
export function decisionRelevantWorkComment(
	db: DbQueryClient,
	request: {
		creatorType?: string;
		creatorId?: string;
		createdAt?: string;
	},
) {
	return decisionRelevantWorkCommentFields(db, {
		createdAt: sql`CAST(${request.createdAt || null} AS TEXT)`,
		creatorType: sql`CAST(${request.creatorType ?? null} AS TEXT)`,
		creatorId: sql`CAST(${request.creatorId || null} AS TEXT)`,
	});
}

/** The same relevance rule for a set of requests held in a query relation. */
export function decisionRelevantWorkCommentFields(
	db: DbQueryClient,
	request: {
		createdAt: SQL;
		creatorType: SQL;
		creatorId: SQL;
	},
) {
	const answerRecord = sql`(${jsonRead(workItemComments.metadata, ["schema"])} = 'tedix.decision-answer.v1' AND ${workItemComments.createdAt} > ${request.createdAt})`;
	return sql`(${request.createdAt} IS NULL OR NOT coalesce(${answerRecord} OR (
		${request.creatorType} IN ('tedi', 'external_agent')
		AND ${request.creatorId} IS NOT NULL
		AND ${workItemComments.authorType} = ${request.creatorType}
		AND ${workItemComments.authorId} = ${request.creatorId}
		AND ${jsonRead(workItemComments.metadata, ["decisionImpact"])} = 'progress'
		AND ${workItemComments.createdAt} > ${request.createdAt}
	), ${booleanValue(false)}))`;
}

/** A new decision wakes an existing deferred lane without revising its contract or source pins. */
export function buildWorkDecisionContinuationStatement(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		kind: "answer" | "approval";
		requestId: string;
		responseId: string;
		at: string;
		body?: string;
	},
	fence?: ReturnType<typeof sql>,
) {
	const signal = {
		kind: p.kind,
		requestId: p.requestId,
		responseId: p.responseId,
		at: p.at,
		...(p.body ? { body: p.body.slice(0, 4000) } : {}),
	};
	return db
		.update(workItems)
		.set({
			metadata: jsonWrite(workItems.metadata, ["decisionContinuation"], signal),
		})
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.id, p.workItemId),
				eq(workItems.disposition, "accepted"),
				fence,
				sql`coalesce(${jsonRead(workItems.metadata, ["decisionContinuation", "at"])}, '') < ${p.at}`,
			),
		)
		.returning({ id: workItems.id });
}

export async function recordWorkDecisionContinuation(
	db: DbQueryClient,
	p: Parameters<typeof buildWorkDecisionContinuationStatement>[1],
) {
	return buildWorkDecisionContinuationStatement(db, p);
}
