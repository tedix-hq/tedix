import {
	and,
	asc,
	eq,
	gt,
	inArray,
	isNotNull,
	max,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkEvent,
	workEvents as d1WorkEvents,
} from "../../schema/work-items";
export async function listWorkItemEvents(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		afterSequence?: number;
		limit?: number;
	},
): Promise<WorkEvent[]> {
	const workEvents = coreTable(db, d1WorkEvents);
	return db
		.select()
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, params.orgId),
				eq(workEvents.workItemId, params.workItemId),
				params.afterSequence === undefined
					? undefined
					: gt(workEvents.sequence, params.afterSequence),
			),
		)
		.orderBy(asc(workEvents.sequence))
		.limit(params.limit ?? 100);
}

/** Ledger rows projected as the `work.item.state_changed` MCP event. */
export const WORK_STATE_CHANGE_EVENT_TYPES = [
	"work.accepted",
	"work.completed",
	"work.cancelled",
	"attempt.settled",
	"attempt.expired",
	"lane.stale",
] as const;

export type WorkStateChangeEventRow = Pick<
	WorkEvent,
	"sequence" | "id" | "workItemId" | "attemptId" | "eventType" | "occurredAt"
> & { outcome: string | null };

/**
 * Org-scoped keyset read of Work state changes after a ledger sequence. The
 * caller exposes `sequence` as an opaque cursor; payload text (summaries,
 * cancel reasons) never leaves this query.
 */
export async function listWorkStateChangeEvents(
	db: DbQueryClient,
	params: {
		orgId: string;
		afterSequence: number;
		workItemId?: string;
		limit: number;
	},
): Promise<WorkStateChangeEventRow[]> {
	const workEvents = coreTable(db, d1WorkEvents);
	return db
		.select({
			sequence: workEvents.sequence,
			id: workEvents.id,
			workItemId: workEvents.workItemId,
			attemptId: workEvents.attemptId,
			eventType: workEvents.eventType,
			occurredAt: workEvents.occurredAt,
			outcome: sql<
				string | null
			>`${jsonRead(db, workEvents.payload, ["outcome"])}`.as("outcome"),
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, params.orgId),
				gt(workEvents.sequence, params.afterSequence),
				inArray(workEvents.eventType, [...WORK_STATE_CHANGE_EVENT_TYPES]),
				params.workItemId
					? eq(workEvents.workItemId, params.workItemId)
					: undefined,
			),
		)
		.orderBy(asc(workEvents.sequence))
		.limit(params.limit);
}

/** Work Item lifecycle MCP events projected from the Work ledger. */
export type WorkLifecycleEventKind = "created" | "assigned" | "closed";

export type WorkLifecycleEventRow = Pick<
	WorkEvent,
	| "sequence"
	| "id"
	| "workItemId"
	| "eventType"
	| "actorType"
	| "actorId"
	| "occurredAt"
> & {
	executorType: string | null;
	executorId: string | null;
	previousExecutorType: string | null;
	previousExecutorId: string | null;
};

/**
 * Org-scoped read of Work created (including delegated children created
 * already accepted), assigned (a changed executor, or Work created with one)
 * or closed (completed or cancelled) after a ledger sequence. Only executor
 * identifiers leave the payload; titles, summaries and reasons never do.
 */
export async function listWorkLifecycleEvents(
	db: DbQueryClient,
	params: {
		orgId: string;
		kind: WorkLifecycleEventKind;
		afterSequence: number;
		workItemId?: string;
		executorId?: string;
		limit: number;
	},
): Promise<WorkLifecycleEventRow[]> {
	const workEvents = coreTable(db, d1WorkEvents);
	const executorId = jsonRead(db, workEvents.payload, ["executor", "id"]);
	const created = or(
		eq(workEvents.eventType, "work.created"),
		and(
			eq(workEvents.eventType, "work.accepted"),
			isNotNull(jsonRead(db, workEvents.payload, ["parentAttemptId"])),
		),
	);
	const kindFilter =
		params.kind === "created"
			? created
			: params.kind === "assigned"
				? or(
						eq(workEvents.eventType, "work.assigned"),
						and(created, isNotNull(executorId)),
					)
				: inArray(workEvents.eventType, ["work.completed", "work.cancelled"]);
	return db
		.select({
			sequence: workEvents.sequence,
			id: workEvents.id,
			workItemId: workEvents.workItemId,
			eventType: workEvents.eventType,
			actorType: workEvents.actorType,
			actorId: workEvents.actorId,
			occurredAt: workEvents.occurredAt,
			executorType: sql<string | null>`${jsonRead(db, workEvents.payload, [
				"executor",
				"type",
			])}`.as("executor_type"),
			executorId: sql<string | null>`${executorId}`.as("executor_id"),
			previousExecutorType: sql<string | null>`${jsonRead(
				db,
				workEvents.payload,
				["previousExecutor", "type"],
			)}`.as("previous_executor_type"),
			previousExecutorId: sql<string | null>`${jsonRead(
				db,
				workEvents.payload,
				["previousExecutor", "id"],
			)}`.as("previous_executor_id"),
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, params.orgId),
				gt(workEvents.sequence, params.afterSequence),
				kindFilter,
				params.workItemId
					? eq(workEvents.workItemId, params.workItemId)
					: undefined,
				params.executorId
					? sql`${executorId} = ${params.executorId}`
					: undefined,
			),
		)
		.orderBy(asc(workEvents.sequence))
		.limit(params.limit);
}

/** The org's current ledger head, used to start a poll "from now". */
export async function getWorkEventHeadSequence(
	db: DbQueryClient,
	orgId: string,
): Promise<number> {
	const workEvents = coreTable(db, d1WorkEvents);
	const [row] = await db
		.select({ head: max(workEvents.sequence) })
		.from(workEvents)
		.where(eq(workEvents.orgId, orgId));
	return row?.head ?? 0;
}
