import { booleanValue, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { workItemComments, workItems } from "../../schema-pg/tables/work";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

/**
 * Unclassified notes remain facts; exempt are the asking agent's declared
 * progress, the record of a person's own card answer, and what an agent or
 * runner posted through a person's command-line login before the answer.
 */
export function decisionRelevantWorkComment(
	db: DbQueryClient,
	request: {
		creatorType?: string;
		creatorId?: string;
		createdAt?: string;
		resolvedAt?: string | null;
	},
) {
	return decisionRelevantWorkCommentFields(db, {
		createdAt: sql`CAST(${request.createdAt || null} AS TEXT)`,
		creatorType: sql`CAST(${request.creatorType ?? null} AS TEXT)`,
		creatorId: sql`CAST(${request.creatorId || null} AS TEXT)`,
		resolvedAt: sql`CAST(${request.resolvedAt || null} AS TEXT)`,
	});
}

/** The same relevance rule for a set of requests held in a query relation. */
export function decisionRelevantWorkCommentFields(
	db: DbQueryClient,
	request: {
		createdAt: SQL;
		creatorType: SQL;
		creatorId: SQL;
		/** Null while the question is open. */
		resolvedAt: SQL;
	},
) {
	const answerRecord = sql`(${jsonRead(workItemComments.metadata, ["schema"])} = 'tedix.decision-answer.v1' AND ${workItemComments.createdAt} > ${request.createdAt})`;
	const metadata = (key: string) => jsonRead(workItemComments.metadata, [key]);
	// The command line stamps the coding session, or its own runner, on a note
	// stored under the person's name; a person at a terminal is stamped "cli".
	// After the answer such a note can correct it, so it blocks the action.
	const agentThroughLogin = sql`(${workItemComments.authorType} = 'user'
		AND ((${metadata("agentSession")} IS NOT NULL AND ${metadata("agentHarness")} <> 'cli')
			OR ${metadata("source")} = 'tedix-dispatcher')
		AND coalesce(${metadata("decisionImpact")}, '') <> 'facts'
		AND ${workItemComments.createdAt} > ${request.createdAt}
		AND (${request.resolvedAt} IS NULL OR ${workItemComments.createdAt} <= ${request.resolvedAt}))`;
	return sql`(${request.createdAt} IS NULL OR NOT coalesce(${answerRecord} OR ${agentThroughLogin} OR (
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
