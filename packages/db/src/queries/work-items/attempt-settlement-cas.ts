import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAdmissions as d1WorkAdmissions } from "../../schema/work-factory";
import {
	type WorkAttempt,
	type WorkAttemptRuntimeState,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { sameSessionWorkEdits } from "./attempt-authority";
import type { SettleWorkItemAttemptParams } from "./attempt-settlement-state";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";

export function buildAttemptSettlementCasStatements(
	db: DbQueryClient,
	params: SettleWorkItemAttemptParams,
	state: {
		prior: WorkAttempt;
		currentWork: WorkItem;
		metadata: WorkAttempt["metadata"];
		resultMatches: boolean;
		pendingOwnerUpdate: SQL | undefined;
		fenceWorkRevision: boolean;
		passParent: Pick<WorkItem, "id" | "version"> | undefined;
		closedWorkVersion: number | undefined;
		runtimeState: WorkAttemptRuntimeState;
		summary: string | undefined;
		settledAt: string;
		settleEventId: string;
	},
) {
	const {
		prior,
		currentWork,
		metadata,
		resultMatches,
		pendingOwnerUpdate,
		fenceWorkRevision,
		passParent,
		closedWorkVersion,
		runtimeState,
		summary,
		settledAt,
		settleEventId,
	} = state;
	const completion = params.completion;
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workItems = coreTable(db, d1WorkItems);
	const workAdmissions = coreTable(db, d1WorkAdmissions);
	const workEvents = coreTable(db, d1WorkEvents);
	const completionFence = completion
		? and(
				eq(workItems.orgId, params.orgId),
				eq(workItems.id, params.workItemId),
				eq(workItems.version, completion.expectedWorkItemVersion),
				eq(workItems.disposition, "accepted"),
			)
		: undefined;
	const editedFence =
		completion &&
		resultMatches &&
		typeof prior.metadata.dispatchVersion === "number"
			? and(
					eq(workAdmissions.workItemVersion, prior.metadata.dispatchVersion),
					sameSessionWorkEdits(
						db,
						prior,
						prior.metadata.dispatchVersion,
						completion.expectedWorkItemVersion,
					),
				)
			: undefined;
	const settleMutation = db
		.update(workAttempts)
		.set({
			runtimeState,
			outcome: params.outcome,
			summary,
			finishedAt: settledAt,
			metadata:
				closedWorkVersion === undefined
					? metadata
					: { ...metadata, closedWorkVersion },
			version: sql`${workAttempts.version} + 1`,
		})
		.where(
			and(
				eq(workAttempts.id, params.attemptId),
				eq(workAttempts.orgId, params.orgId),
				eq(workAttempts.workItemId, params.workItemId),
				eq(workAttempts.executorType, params.executor.type),
				eq(workAttempts.executorId, params.executor.id),
				eq(workAttempts.version, prior.version),
				pendingOwnerUpdate ? sql`NOT (${pendingOwnerUpdate})` : undefined,
				params.sessionId
					? eq(workAttempts.executorSessionId, params.sessionId)
					: isNull(workAttempts.executorSessionId),
				params.externalSessionKey
					? eq(workAttempts.externalSessionKey, params.externalSessionKey)
					: isNull(workAttempts.externalSessionKey),
				inArray(workAttempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				fenceWorkRevision
					? sql`EXISTS (SELECT 1 FROM ${workItems}
						WHERE id = ${params.workItemId} AND org_id = ${params.orgId}
							AND version = ${currentWork.version}
							AND admission_spec_revision = ${currentWork.admissionSpecRevision})`
					: undefined,
				// Keep the Attempt live so the next iteration can reevaluate
				// the linked parent and its completion permissions.
				passParent
					? sql`EXISTS (SELECT 1 FROM ${workItems}
							WHERE id = ${passParent.id} AND org_id = ${params.orgId}
								AND version = ${passParent.version}
								AND review_work_item_id = ${params.workItemId})`
					: undefined,
				completionFence
					? sql`EXISTS (
						SELECT 1 FROM ${workItems}
						JOIN ${workAdmissions} ON ${workAdmissions.id} = ${workAttempts.admissionId}
							AND ${workAdmissions.orgId} = ${workItems.orgId}
							AND ${workAdmissions.workItemId} = ${workItems.id}
							AND ${or(
								and(
									eq(workAdmissions.workItemVersion, workItems.version),
									eq(
										workAdmissions.admissionSpecRevision,
										workItems.admissionSpecRevision,
									),
								),
								editedFence,
							)}
							AND ${workAdmissions.decision} = 'admitted'
						WHERE ${completionFence}
					)`
					: undefined,
				sql`${workAttempts.expiresAt} > ${settledAt}`,
				sql`NOT EXISTS (SELECT 1 FROM work_attempts successor WHERE successor.org_id=${workAttempts.orgId} AND successor.work_item_id=${workAttempts.workItemId} AND successor.attempt_number>${workAttempts.attemptNumber})`,
			),
		)
		.returning();
	const settleEvent = db.insert(workEvents).select(
		db
			.select({
				id: sql<string>`${settleEventId}`.as("id"),
				orgId: workAttempts.orgId,
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				eventType: sql<string>`'attempt.settled'`.as("event_type"),
				actorType: sql<
					"user" | "tedi" | "external_agent"
				>`CASE WHEN ${workAttempts.executorType}='human' THEN 'user' ELSE ${workAttempts.executorType} END`.as(
					"actor_type",
				),
				actorId: workAttempts.executorId,
				actorSessionId: workAttempts.executorSessionId,
				payload: sql<
					Record<string, JsonValue>
				>`${jsonParameter(db, { outcome: params.outcome, summary: summary ?? null })}`.as(
					"payload",
				),
				occurredAt: sql<string>`${settledAt}`.as("occurred_at"),
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.id, params.attemptId),
					eq(workAttempts.version, prior.version + 1),
					eq(workAttempts.runtimeState, runtimeState),
					// Postgres has no changes(); the version CAS plus the
					// finished-at fence identify this batch's winning write.
					coreStore(db) === "postgres"
						? eq(workAttempts.finishedAt, settledAt)
						: sql`changes() = 1`,
				),
			),
	);
	return { settleMutation, settleEvent };
}
