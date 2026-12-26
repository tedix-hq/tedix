import { jsonParameter } from "../../core-store/pg-sql";
import {
	workDue,
	workEvents,
	workInteractions,
	workItemComments,
} from "../../schema-pg/core";
import { and, eq, sql } from "drizzle-orm";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import type { WorkInteraction } from "../../schema/work-interactions";
import { auditWriteTable } from "../audit-delivery/tables";
import {
	withdrawnQuestionNote,
	type WithdrawalCause,
} from "./decision-source-request";
import { interactionAuditTime } from "./interaction-store";

/**
 * Expire only the checked version; keep its facts and history without recording
 * an answer. The same write notes it on the Work and schedules the wake of the
 * agent that asked, so neither can be lost once the question is gone.
 */
export async function retireDecisionSourceCard(
	db: DbQueryClient,
	p: {
		request: Pick<
			WorkInteraction,
			"id" | "orgId" | "version" | "workItemId" | "subject" | "metadata"
		>;
		targetId: string;
		cause: WithdrawalCause;
		now: string;
	},
) {
	const { request, cause, now } = p;
	const { orgId, workItemId } = request;
	const auditEvents = auditWriteTable(db);
	const fence = crypto.randomUUID();
	const noteId = crypto.randomUUID();
	const captured = request.metadata.schema === "tedix.decision-capture.v1";
	// A captured status update asked nothing, and closed Work ends its session.
	const silent =
		captured && (cause === "informational" || cause === "work_closed");
	const wakes = cause !== "work_closed" && !silent;
	const withdrawn = and(
		eq(workInteractions.orgId, orgId),
		eq(workInteractions.id, request.id),
		eq(workInteractions.resolutionFence, fence),
	);
	const note = withdrawnQuestionNote(captured ? null : request.subject, cause);
	const noteMetadata = {
		source: "question-withdrawn",
		requestId: request.id,
		cause,
	};
	const [retired] = await db.batch([
		db
			.update(workInteractions)
			.set({
				status: "expired",
				expiredAt: now,
				resolutionFence: fence,
				version: sql`${workInteractions.version}+1`,
			})
			.where(
				and(
					eq(workInteractions.orgId, orgId),
					eq(workInteractions.id, request.id),
					eq(workInteractions.version, request.version),
					eq(workInteractions.status, "open"),
					eq(workInteractions.targetType, "user"),
					eq(workInteractions.targetId, p.targetId),
				),
			)
			.returning({ id: workInteractions.id }),
		db.insert(auditEvents).select(
			db
				.select({
					id: sql<string>`${fence}`.as("id"),
					organizationId: workInteractions.orgId,
					actorId: sql<string>`'tedix'`.as("actor_id"),
					actorType: sql<string>`'service'`.as("actor_type"),
					action: sql<string>`'decision.sources.expired'`.as("action"),
					resourceType: sql<string>`'work_interaction'`.as("resource_type"),
					resourceId: workInteractions.id,
					metadata:
						sql<string>`${jsonParameter({ reason: "decision_sources_changed", cause, at: now })}`.as(
							"metadata",
						),
					timestamp: sql<number>`${interactionAuditTime(db, now)}`.as(
						"timestamp",
					),
				})
				.from(workInteractions)
				.where(withdrawn),
		),
		...(workItemId && !silent
			? [
					db.insert(workItemComments).select(
						db
							.select({
								id: sql<string>`${noteId}`.as("id"),
								workItemId: sql<string>`${workItemId}`.as("workItemId"),
								orgId: sql<string>`${orgId}`.as("orgId"),
								authorType: sql<string>`'system'`.as("authorType"),
								authorId: sql<string>`'tedix'`.as("authorId"),
								body: sql<string>`${note}`.as("body"),
								metadata: sql<string>`${jsonParameter(noteMetadata)}`.as(
									"metadata",
								),
								createdAt: sql<string>`${now}`.as("createdAt"),
							})
							.from(workInteractions)
							.where(withdrawn),
					),
					// A Work wait reads events, not comments.
					db.insert(workEvents).select(
						db
							.select({
								id: sql<string>`${noteId}`.as("id"),
								orgId: sql<string>`${orgId}`.as("orgId"),
								workItemId: sql<string>`${workItemId}`.as("workItemId"),
								eventType: sql<string>`'comment'`.as("eventType"),
								actorType: sql<string>`'system'`.as("actorType"),
								actorId: sql<string>`'tedix'`.as("actorId"),
								payload:
									sql<string>`${jsonParameter({ ...noteMetadata, summary: note, commentId: noteId })}`.as(
										"payload",
									),
								occurredAt: sql<string>`${now}`.as("occurredAt"),
							})
							.from(workInteractions)
							.where(withdrawn),
					),
				]
			: []),
		// Expiring the question cleared its review timer. A timer on an expired
		// question therefore means its asker still has to be told.
		...(wakes
			? [
					db.insert(workDue).select(
						db
							.select({
								orgId: sql<string>`${orgId}`.as("orgId"),
								kind: sql<"interaction-review-dispatch">`'interaction-review-dispatch'`.as(
									"kind",
								),
								objectId: sql<string>`${request.id}`.as("objectId"),
								dueAt: sql<string>`${now}`.as("dueAt"),
							})
							.from(workInteractions)
							.where(withdrawn),
					),
				]
			: []),
	]);
	if (retired.length && workItemId)
		announceCommittedWorkItemChange(orgId, workItemId);
	return retired;
}
