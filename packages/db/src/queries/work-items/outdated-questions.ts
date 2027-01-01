import { and, eq, ne, or, sql } from "drizzle-orm";
import { anyIds, jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { workItemComments, workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { prefetchDecisionSources } from "./decision-source-prefetch";
import type { WithdrawalCause } from "./decision-source-request";
import { retireDecisionSourceCard } from "./decision-source-retirement";
import { decisionSourcesReview } from "./decision-sources";
import { interactionColumns } from "./interaction-store";

/** Questions one call withdraws; the next change or read continues. */
const OUTDATED_LIMIT = 50;

/**
 * Withdraw the open questions to a person that cite a task as it stood before
 * its latest change. The person can no longer answer them, so whoever asked
 * must not keep seeing them as open. Questions about finished Work are closed
 * by `closeRequestsOfClosedWork`, which keeps the ones that outlive it.
 */
export async function withdrawOutdatedQuestions(
	db: DbQueryClient,
	p: { orgId: string } & (
		| { citesWorkItemId: string }
		| { workItemId: string }
		| { creator: { type: string; id: string }; interactionId?: string }
	),
) {
	const cited = (path: string[]) => {
		const sources = jsonRead(workInteractions.metadata, path, "json");
		return sql`EXISTS (
			SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${sources})='array' THEN ${sources} ELSE '[]'::jsonb END) AS source(value)
			JOIN work_items cited ON cited.org_id=${p.orgId} AND cited.id=source.value->>'id'
			WHERE source.value->>'kind'='work' AND cited.version::text<>source.value->>'version'
			${"citesWorkItemId" in p ? sql`AND cited.id=${p.citesWorkItemId}` : sql``})`;
	};
	const rows = await db
		.select(interactionColumns(db))
		.from(workInteractions)
		.leftJoin(
			workItems,
			and(
				eq(workItems.orgId, workInteractions.orgId),
				eq(workItems.id, workInteractions.workItemId),
			),
		)
		.where(
			and(
				eq(workInteractions.orgId, p.orgId),
				eq(workInteractions.status, "open"),
				eq(workInteractions.targetType, "user"),
				ne(workInteractions.kind, "coordination"),
				"workItemId" in p
					? eq(workInteractions.workItemId, p.workItemId)
					: undefined,
				"creator" in p
					? and(
							sql`${workInteractions.creatorType}=${p.creator.type}`,
							eq(workInteractions.creatorId, p.creator.id),
							p.interactionId
								? eq(workInteractions.id, p.interactionId)
								: undefined,
						)
					: undefined,
				sql`coalesce(${workItems.disposition},'') NOT IN ('completed','cancelled')`,
				or(cited(["decisionSources"]), cited(["decisionDeck", "sources"])),
			),
		)
		.limit(OUTDATED_LIMIT);
	if (!rows.length) return 0;
	const now = new Date().toISOString();
	const prefetch = await prefetchDecisionSources(db, p.orgId, rows);
	let withdrawn = 0;
	for (const request of rows) {
		const review = await decisionSourcesReview(db, p.orgId, request, {
			prefetch,
		});
		if (
			review.current ||
			review.reviewable ||
			review.cause !== "changed_sources" ||
			!request.targetId
		)
			continue;
		withdrawn += (
			await retireDecisionSourceCard(db, {
				request,
				targetId: request.targetId,
				cause: review.cause,
				now,
			})
		).length;
	}
	return withdrawn;
}

/** The same, where a failure must not undo or hide what the caller did. */
export async function tryWithdrawOutdatedQuestions(
	...args: Parameters<typeof withdrawOutdatedQuestions>
) {
	try {
		return await withdrawOutdatedQuestions(...args);
	} catch (error) {
		console.warn("Could not withdraw outdated questions", {
			orgId: args[1].orgId,
			error: error instanceof Error ? error.message : String(error),
		});
		return 0;
	}
}

export type QuestionWithdrawal = { cause: WithdrawalCause; at: string };

const withdrawalRequestId = jsonRead(workItemComments.metadata, ["requestId"]);
const withdrawalCause = jsonRead(workItemComments.metadata, ["cause"]);

function withdrawalNotes(orgId: string) {
	return and(
		eq(workItemComments.orgId, orgId),
		eq(workItemComments.authorType, "system"),
		sql`${jsonRead(workItemComments.metadata, ["source"])} IN ('question-withdrawn','interaction-expiry')`,
	);
}

/** The two withdrawals shown in Open have a note written when the request expires. */
export function hasQuestionWithdrawalNotice(db: DbQueryClient, orgId: string) {
	// Seek by Work and time for each candidate instead of joining all Work notes.
	return sql`(${db
		.select({ id: workItemComments.id })
		.from(workItemComments)
		.where(
			and(
				withdrawalNotes(orgId),
				eq(workItemComments.workItemId, workInteractions.workItemId),
				eq(withdrawalRequestId, workInteractions.id),
				eq(workItemComments.createdAt, workInteractions.expiredAt),
				sql`${withdrawalCause} IN ('changed_sources','work_closed')`,
			),
		)
		.limit(1)}) IS NOT NULL`;
}

/** Why and when Tedix closed these unanswered questions, from the Work's notes. */
export async function listQuestionWithdrawals(
	db: DbQueryClient,
	orgId: string,
	requests: readonly {
		id: string;
		workItemId: string | null;
		status: string;
	}[],
): Promise<Map<string, QuestionWithdrawal>> {
	const closed = requests.filter(
		(request) => request.workItemId && request.status === "expired",
	);
	if (!closed.length) return new Map();
	const rows = await db
		.select({
			requestId: sql<string>`${withdrawalRequestId}`.as("request_id"),
			cause: sql<WithdrawalCause>`${withdrawalCause}`.as("cause"),
			at: workItemComments.createdAt,
		})
		.from(workItemComments)
		.where(
			and(
				withdrawalNotes(orgId),
				anyIds(workItemComments.workItemId, [
					...new Set(closed.map((request) => request.workItemId!)),
				]),
				sql`${withdrawalCause} IS NOT NULL`,
				anyIds(
					withdrawalRequestId,
					closed.map((request) => request.id),
				),
			),
		);
	return new Map(
		rows.map(({ requestId, cause, at }) => [requestId, { cause, at }]),
	);
}
