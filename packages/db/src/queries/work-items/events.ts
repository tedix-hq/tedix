import { jsonRead } from "../../core-store/pg-sql";
import {
	workCaseItems,
	workEvents,
	workItems,
} from "../../schema-pg/tables/work";
import type { z } from "zod";
import type { PollWorkStateChangesResultSchema } from "@tedix/api-contract/schemas/mcp-events";
import {
	and,
	asc,
	countDistinct,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNotNull,
	lt,
	lte,
	max,
	or,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkEvent } from "../../schema/work-events";
import { noteWorkItemChange } from "../../core-store/work-change";
import { excludeWorkItemProject } from "./project-access";

export async function recordObservedWorkDeployments(
	db: DbQueryClient,
	input: {
		orgId: string;
		liveAt: string;
		surface: string;
		/** GitHub owner/name the commits belong to; omit for other sources. */
		repository?: string;
		work: { workItemId: string; commitSha: string }[];
	},
) {
	const events = workEvents;
	const items = workItems;
	const unique = [
		...new Map(
			input.work.map((row) => [`${row.workItemId}:${row.commitSha}`, row]),
		).values(),
	];
	for (let offset = 0; offset < unique.length; offset += 8) {
		const batch = unique.slice(offset, offset + 8);
		const known = new Set(
			(
				await db
					.select({ id: items.id })
					.from(items)
					.where(
						and(
							eq(items.orgId, input.orgId),
							inArray(
								items.id,
								batch.map((row) => row.workItemId),
							),
						),
					)
			).map((row) => row.id),
		);
		const values = batch
			.filter((row) => known.has(row.workItemId))
			.map((row) => ({
				id: `work-live:${row.workItemId}:${row.commitSha}`,
				orgId: input.orgId,
				workItemId: row.workItemId,
				eventType: "work.went_live",
				actorType: "system" as const,
				actorId: "ship",
				payload: {
					commitSha: row.commitSha,
					surface: input.surface,
					...(input.repository ? { repository: input.repository } : {}),
				},
				occurredAt: input.liveAt,
			}));
		if (!values.length) continue;
		const inserted = await db
			.insert(events)
			.values(values)
			.onConflictDoNothing()
			.returning({ workItemId: events.workItemId });
		for (const { workItemId } of inserted)
			noteWorkItemChange(input.orgId, workItemId);
	}
}

export async function listLiveWorkDeployments(
	db: DbQueryClient,
	orgId: string,
	since: string,
	until: string,
) {
	const events = workEvents;
	const items = workItems;
	const filter = and(
		eq(events.orgId, orgId),
		eq(events.eventType, "work.went_live"),
		gte(events.occurredAt, since),
		lte(events.occurredAt, until),
	);
	const latest = sql<string>`max(${events.occurredAt})`;
	const [totals, recent] = await db.batch([
		db
			.select({ total: countDistinct(events.workItemId) })
			.from(events)
			.where(filter),
		db
			.select({
				id: items.id,
				title: items.title,
				liveAt: latest.as("live_at"),
			})
			.from(events)
			.innerJoin(
				items,
				and(eq(items.orgId, events.orgId), eq(items.id, events.workItemId)),
			)
			.where(filter)
			.groupBy(items.id, items.title)
			.orderBy(desc(latest), desc(items.id))
			.limit(30),
	]);
	return { total: totals[0]?.total ?? 0, recent };
}

export async function listWorkItemEvents(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		afterSequence?: number;
		beforeSequence?: number;
		newestFirst?: boolean;
		limit?: number;
	},
): Promise<WorkEvent[]> {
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
				params.beforeSequence === undefined
					? undefined
					: lt(workEvents.sequence, params.beforeSequence),
			),
		)
		.orderBy(
			params.newestFirst ? desc(workEvents.sequence) : asc(workEvents.sequence),
		)
		.limit(params.limit ?? 100);
}

/** Find a newly posted, exact comment without returning any comment text. */
export async function hasMatchingWorkCommentEvent(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		afterSequence: number;
		since: string;
		expiresAt: string;
		postedTextHash: string;
		requesterId: string;
		tediId: string | null;
	},
): Promise<boolean> {
	const [match] = await db
		.select({ id: workEvents.id })
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, input.orgId),
				eq(workEvents.workItemId, input.workItemId),
				eq(workEvents.eventType, "comment"),
				gt(workEvents.sequence, input.afterSequence),
				gte(workEvents.occurredAt, input.since),
				sql`${workEvents.occurredAt} < ${input.expiresAt}`,
				eq(
					jsonRead(workEvents.payload, ["postedTextHash"]),
					input.postedTextHash,
				),
				sql`${jsonRead(workEvents.payload, ["commentId"])} = ${workEvents.id}`,
				sql`NOT (
					${workEvents.actorType} = 'system'
					OR (${workEvents.actorType} = 'user' AND ${workEvents.actorId} = ${input.requesterId})
					OR (${workEvents.actorType} = 'tedi' AND ${workEvents.actorId} IS NOT DISTINCT FROM ${input.tediId})
				)`,
			),
		)
		.limit(1);
	return Boolean(match);
}

/** The human who saved this exact version, from the event committed with it. */
export async function getWorkItemSpecificationAuthor(
	db: DbQueryClient,
	{
		orgId,
		workItemId,
		version,
	}: { orgId: string; workItemId: string; version: number },
): Promise<string | null> {
	const [event] = await db
		.select({ actorId: workEvents.actorId })
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, orgId),
				eq(workEvents.workItemId, workItemId),
				eq(workEvents.eventType, "work.specification_updated"),
				eq(workEvents.actorType, "user"),
				eq(
					jsonRead(workEvents.payload, ["workItemVersion"], "number"),
					version,
				),
			),
		)
		.orderBy(desc(workEvents.sequence))
		.limit(1);
	return event?.actorId ?? null;
}

export async function listWorkItemVersionChanges(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		afterVersion: number;
		throughVersion: number;
		limit?: number;
	},
): Promise<{
	changes: {
		workItemVersion: number;
		eventType: string;
		changedFields: unknown;
		occurredAt: string;
	}[];
	truncated: boolean;
}> {
	const workItemVersion = jsonRead(
		workEvents.payload,
		["workItemVersion"],
		"number",
	).mapWith(Number);
	const changedFields = jsonRead(
		workEvents.payload,
		["changedFields"],
		"json",
	).mapWith((value) => {
		if (typeof value !== "string") return value;
		try {
			return JSON.parse(value) as unknown;
		} catch {
			return null;
		}
	});
	const cap = Math.min(Math.max(params.limit ?? 50, 1), 50);
	const rows = await db
		.select({
			workItemVersion: workItemVersion.as("work_item_version"),
			eventType: workEvents.eventType,
			changedFields: changedFields.as("changed_fields"),
			occurredAt: workEvents.occurredAt,
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, params.orgId),
				eq(workEvents.workItemId, params.workItemId),
				isNotNull(workItemVersion),
				gt(workItemVersion, params.afterVersion),
				lte(workItemVersion, params.throughVersion),
			),
		)
		.orderBy(asc(workItemVersion), asc(workEvents.sequence))
		.limit(cap + 1);
	return {
		changes: rows.slice(0, cap),
		truncated: rows.length > cap,
	};
}

/** Ledger rows projected as the `work.item.state_changed` MCP event. */
const CHANGE_BY_EVENT_TYPE = {
	"work.accepted": { change: "accepted", disposition: "accepted" },
	"work.completed": { change: "completed", disposition: "completed" },
	"work.cancelled": { change: "cancelled", disposition: "cancelled" },
	"attempt.started": { change: "attempt_started", disposition: null },
	"attempt.settled": { change: "attempt_settled", disposition: null },
	"attempt.expired": { change: "attempt_expired", disposition: null },
	"lane.stale": { change: "lane_stale", disposition: null },
	"work.handed_in": { change: "handed_in", disposition: null },
	"work.review_failed": { change: "check_failed", disposition: null },
	"work.check_run_failed": { change: "check_failed", disposition: null },
	"work.review_cannot_judge": {
		change: "check_cannot_judge",
		disposition: null,
	},
	"work.check_observed": { change: "check_observed", disposition: null },
	"work.review_queued": { change: "check_queued", disposition: null },
} as const;

const WORK_STATE_CHANGE_EVENT_TYPES = Object.keys(CHANGE_BY_EVENT_TYPE);

/** Project-indexed ledger for a group's current members. Never expose payloads. */
export async function readWorkGroupChanges(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		epicId: string;
		afterSequence?: number;
		limit: number;
	},
) {
	const events = workEvents;
	const projectScope = and(
		eq(events.orgId, p.orgId),
		eq(events.projectId, p.projectId),
	);
	const [head] = await db
		.select({ sequence: events.sequence })
		.from(events)
		.where(projectScope)
		.orderBy(desc(events.sequence))
		.limit(1);
	const through = head?.sequence ?? 0;
	const after = p.afterSequence;
	if (after === undefined || after >= through)
		return { changes: [], afterSequence: after ?? through, hasMore: false };

	const items = workItems;
	const links = workCaseItems;
	const members = db
		.select({ id: items.id })
		.from(links)
		.innerJoin(
			items,
			and(eq(items.orgId, links.orgId), eq(items.id, links.workItemId)),
		)
		.where(
			and(
				eq(links.orgId, p.orgId),
				eq(links.caseId, p.epicId),
				eq(items.projectId, p.projectId),
			),
		);
	const rows = await db
		.select({
			sequence: events.sequence,
			id: events.id,
			workItemId: events.workItemId,
			type: events.eventType,
			timestamp: events.occurredAt,
		})
		.from(events)
		.where(
			and(
				projectScope,
				// bound-params: membership is resolved with org, group and project IDs.
				inArray(events.workItemId, members),
				gt(events.sequence, after),
				lte(events.sequence, through),
			),
		)
		.orderBy(asc(events.sequence))
		.limit(p.limit + 1);
	const changes = rows.slice(0, p.limit);
	const hasMore = rows.length > p.limit;
	return {
		changes,
		afterSequence: hasMore ? changes.at(-1)!.sequence : through,
		hasMore,
	};
}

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
		excludeProjectId?: string;
		limit: number;
	},
): Promise<WorkStateChangeEventRow[]> {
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
			>`${jsonRead(workEvents.payload, ["outcome"])}`.as("outcome"),
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, params.orgId),
				gt(workEvents.sequence, params.afterSequence),
				inArray(workEvents.eventType, [...WORK_STATE_CHANGE_EVENT_TYPES]),
				excludeWorkItemProject(
					db,
					workEvents.workItemId,
					params.orgId,
					params.excludeProjectId,
				),
				params.workItemId
					? eq(workEvents.workItemId, params.workItemId)
					: undefined,
			),
		)
		.orderBy(asc(workEvents.sequence))
		.limit(params.limit);
}

/** Shared MCP state feed for pulls, webhooks and in-product subscribers. */
export async function readWorkStateChanges(
	db: DbQueryClient,
	input: {
		orgId: string;
		afterSequence?: number | null;
		workItemId?: string;
		excludeProjectId?: string;
		limit: number;
	},
): Promise<z.infer<typeof PollWorkStateChangesResultSchema>> {
	const { orgId, afterSequence, workItemId, limit, excludeProjectId } = input;
	if (afterSequence == null)
		return {
			events: [],
			afterSequence: await getWorkEventHeadSequence(db, orgId),
			hasMore: false,
		};
	const rows = await listWorkStateChangeEvents(db, {
		orgId,
		afterSequence,
		workItemId,
		excludeProjectId,
		limit: limit + 1,
	});
	const page = rows.slice(0, limit);
	return {
		events: page.map((row) => {
			const mapped =
				CHANGE_BY_EVENT_TYPE[
					row.eventType as keyof typeof CHANGE_BY_EVENT_TYPE
				];
			return {
				eventId: `evt_work_${row.id}`,
				timestamp: row.occurredAt,
				data: {
					organization_id: orgId,
					work_item_id: row.workItemId,
					change: mapped.change,
					disposition: mapped.disposition,
					attempt_id: row.attemptId,
					attempt_outcome:
						mapped.change === "attempt_settled" ||
						mapped.change === "attempt_expired"
							? row.outcome
							: null,
				},
			};
		}),
		afterSequence: page.at(-1)?.sequence ?? afterSequence,
		hasMore: rows.length > limit,
	};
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
		excludeProjectId?: string;
		limit: number;
	},
): Promise<WorkLifecycleEventRow[]> {
	const executorId = jsonRead(workEvents.payload, ["executor", "id"]);
	const created = or(
		eq(workEvents.eventType, "work.created"),
		and(
			eq(workEvents.eventType, "work.accepted"),
			isNotNull(jsonRead(workEvents.payload, ["parentAttemptId"])),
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
			executorType: sql<string | null>`${jsonRead(workEvents.payload, [
				"executor",
				"type",
			])}`.as("executor_type"),
			executorId: sql<string | null>`${executorId}`.as("executor_id"),
			previousExecutorType: sql<string | null>`${jsonRead(workEvents.payload, [
				"previousExecutor",
				"type",
			])}`.as("previous_executor_type"),
			previousExecutorId: sql<string | null>`${jsonRead(workEvents.payload, [
				"previousExecutor",
				"id",
			])}`.as("previous_executor_id"),
		})
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, params.orgId),
				gt(workEvents.sequence, params.afterSequence),
				kindFilter,
				excludeWorkItemProject(
					db,
					workEvents.workItemId,
					params.orgId,
					params.excludeProjectId,
				),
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
	workItemId?: string,
): Promise<number> {
	const [row] = await db
		.select({ head: max(workEvents.sequence) })
		.from(workEvents)
		.where(
			and(
				eq(workEvents.orgId, orgId),
				workItemId ? eq(workEvents.workItemId, workItemId) : undefined,
			),
		);
	return row?.head ?? 0;
}
