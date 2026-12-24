/**
 * Runtime events that retention moved to the D1 log partitions. Each reader
 * applies the same filters, cursor and limit as its Postgres counterpart; the
 * caller merges the pages.
 */
import {
	type SQL,
	and,
	asc,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	lte,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { tediRuntimeEvents } from "../schema/runtime-event-ledgers";
import type { TenantScope } from "../tenant-scope";
import {
	type TediRuntimeEventCursor,
	type TediRuntimeEventKind,
	type TediRuntimeEventRow,
	runtimeRowsBefore,
} from "./tedi-runtime-event-writes";

export type TediRuntimeEventQuery = {
	tediId: string;
	conversationId?: string;
	runId?: string;
	runIds?: string[];
	kind?: TediRuntimeEventKind;
	kinds?: TediRuntimeEventKind[];
	before?: TediRuntimeEventCursor;
	/** Only events created at or after this ISO time; bounds the index scan. */
	since?: string;
	order?: "asc" | "desc";
	limit?: number;
	signal?: AbortSignal;
} & TenantScope;

/** Explicit expressions keep the row mapping when FROM carries an index hint. */
const eventColumns = Object.fromEntries(
	Object.entries(getColumns(tediRuntimeEvents)).map(([key, column]) => [
		key,
		sql`${column}`.mapWith(column),
	]),
) as {
	[Key in keyof TediRuntimeEventRow]: SQL<TediRuntimeEventRow[Key]>;
};

/**
 * D1 can choose a broad tedi/kind or organization scan when ORDER BY and LIMIT
 * dominate the estimate. Pin the selective prefix for scoped reads.
 */
function scopedSource(input: TediRuntimeEventQuery): SQL {
	if (input.runId && input.kind && input.order)
		return sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_org_run_kind_cursor`;
	if (input.runId || input.runIds)
		return input.kind || (input.kinds && !input.order)
			? sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_run_kind_created`
			: sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_run_created`;
	if (input.conversationId)
		return input.kind
			? sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_conversation_kind_cursor`
			: sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_conversation_created`;
	return sql`${tediRuntimeEvents}`;
}

export function listPartitionTediRuntimeEvents(
	partition: DbQueryClient,
	input: TediRuntimeEventQuery & { limit: number },
): Promise<TediRuntimeEventRow[]> {
	const direction = input.order === "asc" ? asc : desc;
	return partition
		.select(eventColumns)
		.from(scopedSource(input))
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				input.conversationId
					? eq(tediRuntimeEvents.conversationId, input.conversationId)
					: undefined,
				input.runId ? eq(tediRuntimeEvents.runId, input.runId) : undefined,
				input.runIds
					? sql`${tediRuntimeEvents.runId} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(input.runIds)])}))`
					: undefined,
				input.kind ? eq(tediRuntimeEvents.kind, input.kind) : undefined,
				input.kinds
					? // bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
						inArray(tediRuntimeEvents.kind, input.kinds)
					: undefined,
				input.since ? gte(tediRuntimeEvents.createdAt, input.since) : undefined,
				runtimeRowsBefore(tediRuntimeEvents, input.before),
			),
		)
		.orderBy(
			...(input.order
				? [
						direction(tediRuntimeEvents.createdAt),
						direction(tediRuntimeEvents.id),
					]
				: []),
		)
		.limit(input.limit);
}

export function listPartitionTranscriptRows(
	partition: DbQueryClient,
	input: {
		tediId: string;
		conversationId: string;
		before?: TediRuntimeEventCursor | string;
		limit: number;
	} & TenantScope,
): Promise<TediRuntimeEventRow[]> {
	return partition
		.select()
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				eq(tediRuntimeEvents.conversationId, input.conversationId),
				inArray(tediRuntimeEvents.kind, [
					"message.received",
					"message.delta",
					"message.completed",
					"run.completed",
				]),
				runtimeRowsBefore(tediRuntimeEvents, input.before),
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt), desc(tediRuntimeEvents.id))
		.limit(input.limit);
}

export function listPartitionObservabilityRows(
	partition: DbQueryClient,
	input: {
		organizationId: string;
		tediId: string;
		from: string;
		to: string;
		limit: number;
	},
) {
	return partition
		.select({
			id: tediRuntimeEvents.id,
			kind: tediRuntimeEvents.kind,
			runId: tediRuntimeEvents.runId,
			traceId: tediRuntimeEvents.traceId,
			payload: tediRuntimeEvents.payload,
			createdAt: tediRuntimeEvents.createdAt,
		})
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				gte(tediRuntimeEvents.createdAt, input.from),
				lte(tediRuntimeEvents.createdAt, input.to),
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt), desc(tediRuntimeEvents.id))
		.limit(input.limit);
}
