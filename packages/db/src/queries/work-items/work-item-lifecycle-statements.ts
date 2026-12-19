import { coreTable } from "../../core-store/client";
import { jsonRead, jsonParameter } from "../../core-store/dialect";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, gt, inArray, isNull, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import type { WorkItemDisposition } from "../../schema/work-item-enums";
import {
	type WorkItem,
	workItemComments,
	workItems,
} from "../../schema/work-items";
import { getScopedWorkItem, type WorkActor } from "./factory-state";
import { noteWorkItemChange } from "../../core-store/work-change";

/** Ledger row for a changed Work executor; feeds the `work.item.assigned` event. */
export const WORK_ASSIGNED_EVENT_TYPE = "work.assigned";

/** Executor identifiers only; never the Work text or dispatch notes. */
export function workAssignmentPayload(
	to: { type: string; id: string },
	from?: { executorType: string | null; executorId: string | null } | null,
): Record<string, JsonValue> {
	return {
		executor: { type: to.type, id: to.id },
		previousExecutor:
			from?.executorType && from.executorId
				? { type: from.executorType, id: from.executorId }
				: null,
	};
}

export function lifecycleEventInsert(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		disposition: WorkItemDisposition;
		expectedVersion: number;
		specificationUpdateId?: string;
		proposalDecisionId?: string;
		requiresPreviousWrite?: boolean;
		eventId?: string;
		eventType: string;
		actor: WorkActor;
		occurredAt: string;
		payload?: Record<string, JsonValue>;
	},
) {
	const storeWorkEvents = coreTable(db, workEvents);
	const storeWorkItems = coreTable(db, workItems);
	const eventId = params.eventId ?? crypto.randomUUID();
	noteWorkItemChange(params.orgId, params.workItemId);
	return db.insert(storeWorkEvents).select(
		db
			.select({
				id: sql<string>`${eventId}`.as("id"),
				orgId: storeWorkItems.orgId,
				workItemId: storeWorkItems.id,
				attemptId: sql<null>`NULL`.as("attempt_id"),
				eventType: sql<string>`${params.eventType}`.as("event_type"),
				actorType: sql<typeof params.actor.type>`${params.actor.type}`.as(
					"actor_type",
				),
				actorId: sql<string>`${params.actor.id}`.as("actor_id"),
				actorSessionId: sql<
					string | null
				>`${params.actor.sessionId ?? null}`.as("actor_session_id"),
				payload: sql<Record<string, JsonValue>>`${jsonParameter(db, {
					...params.payload,
					...(params.actor.delegatedCompletion
						? {
								onBehalfOf: params.actor.delegatedCompletion.onBehalfOf,
								delegatedAttemptId: params.actor.delegatedCompletion.attemptId,
							}
						: {}),
					workItemVersion: params.expectedVersion,
				})}`.as("payload"),
				occurredAt: sql<string>`${params.occurredAt}`.as("occurred_at"),
			})
			.from(storeWorkItems)
			.where(
				and(
					eq(storeWorkItems.orgId, params.orgId),
					eq(storeWorkItems.id, params.workItemId),
					eq(storeWorkItems.disposition, params.disposition),
					eq(storeWorkItems.version, params.expectedVersion),
					params.requiresPreviousWrite ? sql`changes() = 1` : undefined,
					params.proposalDecisionId === undefined
						? undefined
						: sql`${jsonRead(db, storeWorkItems.metadata, ["proposalDecisionId"])} = ${params.proposalDecisionId}`,
					params.specificationUpdateId === undefined
						? undefined
						: sql`${jsonRead(db, storeWorkItems.metadata, ["specificationUpdateId"])}=${params.specificationUpdateId}`,
				),
			),
	);
}

export function dispatchReceiptInsert(
	db: DbQueryClient,
	item: WorkItem,
	executor: string,
	at: string,
	receiptId: string,
) {
	const storeWorkItemComments = coreTable(db, workItemComments);
	const storeWorkItems = coreTable(db, workItems);
	return db.insert(storeWorkItemComments).select(
		db
			.select({
				id: sql<string>`${receiptId}`.as("id"),
				workItemId: storeWorkItems.id,
				orgId: storeWorkItems.orgId,
				authorType: sql<string>`'system'`.as("author_type"),
				authorId: sql<string>`'lane-dispatch'`.as("author_id"),
				body: sql<string>`${`Dispatched to ${executor} at ${at}`}`.as("body"),
				metadata: sql<Record<string, JsonValue>>`'{}'`.as("metadata"),
				createdAt: sql<string>`${at}`.as("created_at"),
			})
			.from(storeWorkItems)
			.where(
				and(
					eq(storeWorkItems.orgId, item.orgId),
					eq(storeWorkItems.id, item.id),
					eq(storeWorkItems.version, item.version + 1),
					eq(storeWorkItems.updatedAt, at),
					sql`${jsonRead(db, storeWorkItems.metadata, ["laneDispatchReceiptId"])} = ${receiptId}`,
				),
			),
	);
}

/**
 * Why a guarded Work write matched no row. The same refusal used to read
 * "terminal" for accepted Work that a live Attempt or a concurrent version
 * held, so reads said accepted while writes said terminal. Read the row
 * again and name the guard that actually refused.
 */
export async function refusedWorkWriteReason(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		expectedVersion: number;
		at: string;
		terminal: string;
		action: string;
	},
): Promise<string> {
	const current = await getScopedWorkItem(db, p.orgId, p.workItemId);
	if (
		current.disposition === "completed" ||
		current.disposition === "cancelled"
	)
		return `${p.terminal}: it is already ${current.disposition}`;
	if (current.version !== p.expectedVersion)
		return `Work changed before it could be ${p.action}: version ${current.version}, expected ${p.expectedVersion}. Read it again`;
	const storeWorkAttempts = coreTable(db, workAttempts);
	const live = (
		await db
			.select({ id: storeWorkAttempts.id })
			.from(storeWorkAttempts)
			.where(
				and(
					eq(storeWorkAttempts.orgId, p.orgId),
					eq(storeWorkAttempts.workItemId, p.workItemId),
					inArray(storeWorkAttempts.runtimeState, [
						"queued",
						"running",
						"waiting",
						"retrying",
					]),
					or(
						isNull(storeWorkAttempts.expiresAt),
						gt(storeWorkAttempts.expiresAt, p.at),
					),
				),
			)
			.limit(1)
	)[0];
	if (live)
		return `Work is ${current.disposition} with active Attempt ${live.id}; it cannot be ${p.action} until that Attempt settles`;
	return `Work is ${current.disposition} and cannot be ${p.action} in its current state`;
}
