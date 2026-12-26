import type { workInteractions as pgWorkInteractions } from "../../schema-pg/core";
import {
	anyIds,
	booleanValue,
	jsonRead,
	jsonWrite,
} from "../../core-store/pg-sql";
import { workInteractions } from "../../schema-pg/core";
import { and, asc, eq, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkInteraction } from "../../schema/work-interactions";
import { interactionColumns } from "./interaction-store";

/** Global scheduler read. Finished Work and ended owner sessions never get nudged. A withdrawn question wakes its asker once. */
export async function listDueWorkInteractionReviews(
	db: DbQueryClient,
	now: string,
	dueIds?: string[],
) {
	return db
		.select(interactionColumns(db))
		.from(workInteractions)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				dueIds ? anyIds(workInteractions.id, dueIds) : undefined,
				eq(workInteractions.targetType, "user"),
				sql`${workInteractions.kind}<>'coordination'`,
				or(
					and(
						sql`((${workInteractions.status}='open'
					AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${now})
					AND coalesce(${jsonRead(workInteractions.metadata, ["followThrough", "reviewAt"])},${sql`to_char((${workInteractions.createdAt}::timestamptz + interval '3 days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`})<=${now}
					AND coalesce(${jsonRead(workInteractions.metadata, ["followThrough", "reviewWakeVersion"], "number")},0)<>${workInteractions.version})
				 OR (${workInteractions.status}='resolved'
					AND coalesce(${jsonRead(workInteractions.metadata, ["followThrough", "continuationRetryAt"])},'')<=${now}
					AND EXISTS (SELECT 1 FROM work_interaction_responses r WHERE r.org_id=${workInteractions.orgId} AND r.interaction_id=${workInteractions.id}
						AND (r.resolves_request=${booleanValue(true)} OR ${jsonRead(sql`r.metadata`, ["corrects"])} IS NOT NULL)
						AND coalesce(${jsonRead(sql`r.metadata`, ["delivery"])},'')<>'none'
						AND r.responded_at<=${new Date(Date.parse(now) - 300_000).toISOString()}
						AND r.id ${sql`IS DISTINCT FROM`} ${jsonRead(workInteractions.metadata, ["followThrough", "receipt", "responseId"])}
						AND NOT EXISTS (SELECT 1 FROM work_interaction_responses newer WHERE newer.org_id=r.org_id AND newer.interaction_id=r.interaction_id AND (newer.resolves_request=${booleanValue(true)} OR ${jsonRead(sql`newer.metadata`, ["corrects"])} IS NOT NULL) AND (newer.responded_at>r.responded_at OR (newer.responded_at=r.responded_at AND newer.id>r.id))))))`,
						ownedOnLiveWork(workInteractions),
					),
					withdrawalWakeDue(workInteractions),
				),
			),
		)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(50);
}

function onLiveWork(workInteractions: typeof pgWorkInteractions) {
	return sql`NOT EXISTS (SELECT 1 FROM work_items w WHERE w.org_id=${workInteractions.orgId} AND w.id=${workInteractions.workItemId} AND w.disposition IN ('completed','cancelled'))`;
}

function askerCanAct(workInteractions: typeof pgWorkInteractions) {
	return sql`((${workInteractions.creatorType}='tedi' AND EXISTS (SELECT 1 FROM tedis t WHERE t.id=${workInteractions.creatorId} AND t.organization_id=${workInteractions.orgId} AND t.status='active')) OR
		(${workInteractions.creatorType}='external_agent' AND EXISTS (SELECT 1 FROM external_agent_sessions s WHERE s.id=${workInteractions.creatorSessionId} AND s.organization_id=${workInteractions.orgId} AND s.principal_id=${workInteractions.creatorId} AND s.status='active')))`;
}

/** Only a withdrawal leaves a timer on a closed question; its wake clears it. */
function withdrawalWakeDue(workInteractions: typeof pgWorkInteractions) {
	return and(
		// Changed sources expire a question; the Decisions sweep cancels it.
		sql`${workInteractions.status} IN ('expired','cancelled')`,
		sql`EXISTS (SELECT 1 FROM work_due d WHERE d.org_id=${workInteractions.orgId} AND d.kind='interaction-review-dispatch' AND d.object_id=${workInteractions.id})`,
		onLiveWork(workInteractions),
		askerCanAct(workInteractions),
	);
}

/** Its Work is still open and its asker (or the Work's owner tedi) can still act. */
function ownedOnLiveWork(workInteractions: typeof pgWorkInteractions) {
	return sql`${onLiveWork(workInteractions)}
		AND (${askerCanAct(workInteractions)} OR EXISTS (SELECT 1 FROM work_items w JOIN tedis t ON t.id=w.accountable_owner_id AND t.organization_id=w.org_id WHERE w.org_id=${workInteractions.orgId} AND w.id=${workInteractions.workItemId} AND w.accountable_owner_type='tedi' AND t.status='active' AND t.retired_at IS NULL))`;
}

/**
 * Of the claimed review timers, those that can never come due as the
 * interaction stands: it is gone, expired, closed, on finished Work, or its
 * owner can no longer act. Their timer is retired; any later write to the
 * interaction re-arms it. Timers this omits but the due read skipped (an
 * answer under five minutes old) only wait.
 */
export async function listUnreviewableInteractionIds(
	db: DbQueryClient,
	now: string,
	ids: string[],
) {
	if (!ids.length) return [];
	const live = await db
		.select({ id: workInteractions.id })
		.from(workInteractions)
		.where(
			and(
				// bound-params: internal selector from claimWorkDue, LIMIT 50.
				anyIds(workInteractions.id, ids),
				eq(workInteractions.targetType, "user"),
				sql`${workInteractions.kind}<>'coordination'`,
				sql`(${workInteractions.status}='resolved' OR (${workInteractions.status}='open' AND (${workInteractions.expiresAt} IS NULL OR ${workInteractions.expiresAt}>${now})))`,
				ownedOnLiveWork(workInteractions),
			),
		);
	const reviewable = new Set(live.map((row) => row.id));
	return ids.filter((id) => !reviewable.has(id));
}

export async function recordWorkInteractionReviewWake(
	db: DbQueryClient,
	row: WorkInteraction,
	now: string,
	runId: string | null,
) {
	await db
		.update(workInteractions)
		.set({
			metadata:
				row.status === "resolved"
					? jsonWrite(
							jsonWrite(
								jsonWrite(
									workInteractions.metadata,
									["followThrough", "continuationWakeAt"],
									now,
								),
								["followThrough", "continuationRunId"],
								runId,
							),
							["followThrough", "continuationRetryAt"],
							new Date(Date.parse(now) + 6 * 3_600_000).toISOString(),
						)
					: jsonWrite(
							jsonWrite(
								workInteractions.metadata,
								["followThrough", "reviewWakeVersion"],
								row.version,
							),
							["followThrough", "reviewRunId"],
							runId,
						),
		})
		.where(
			and(
				eq(workInteractions.orgId, row.orgId),
				eq(workInteractions.id, row.id),
				eq(workInteractions.version, row.version),
				eq(workInteractions.status, row.status),
			),
		);
}

/** Recognize a manually prepared deadline card before the automatic source runs. */
export async function getDeadlineDecision(
	db: DbQueryClient,
	input: {
		orgId: string;
		userId: string;
		workItemId: string;
		deadlineKey: string;
	},
) {
	return (
		(
			await db
				.select(interactionColumns(db))
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, input.orgId),
						eq(workInteractions.workItemId, input.workItemId),
						eq(workInteractions.targetType, "user"),
						eq(workInteractions.targetId, input.userId),
						sql`${workInteractions.source} = 'deadline-decisions'`,
						sql`${jsonRead(workInteractions.metadata, ["deadlineKey"])} = ${input.deadlineKey}`,
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
