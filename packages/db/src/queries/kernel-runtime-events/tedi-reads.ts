import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	type SQL,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore, likeText } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { type TediRuntimeEventKind } from "../../schema/cognitive-runtime-enums";
import { tediRuntimeEvents as d1TediRuntimeEvents } from "../../schema/runtime-event-ledgers";
import { recentTediRuntimeEventPrimary } from "../tedi-runtime-event-writes";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	compareCreatedAtId,
	mergeLogStoreRows,
	readLogStores,
} from "../../utils/log-store";
import {
	unindexedKindIn,
	unindexedOrganizationId,
} from "../../utils/tedi-runtime-event-predicates";

export type TediRuntimeEventRow = typeof d1TediRuntimeEvents.$inferSelect;

export async function listTediRuntimeEvents(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		tediId: string;
		runId?: string;
		runIds?: string[];
		runIdPrefix?: string;
		kinds?: readonly TediRuntimeEventKind[];
		/** Only events created at or after this time; also skips older log partitions. */
		since?: string;
		order?: "asc" | "desc";
		limit?: number;
		offset?: number;
		signal?: AbortSignal;
	} & TenantScope,
): Promise<TediRuntimeEventRow[]> {
	const tediRuntimeEvents = coreTable(db, d1TediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	if (input.kinds?.length === 0) return [];
	if (input.runIds?.length === 0) return [];
	const recentPrimary = recentTediRuntimeEventPrimary(db, input.since);
	if (recentPrimary) return listTediRuntimeEvents(recentPrimary, input);
	const pages = await readLogStores(
		db,
		(store) =>
			listTediRuntimeEvents(store, {
				...input,
				limit:
					input.limit === undefined
						? undefined
						: input.limit + (input.offset ?? 0),
				offset: undefined,
			}),
		{
			from: input.since,
			cachedRangesOnly:
				input.limit === 1 &&
				!!input.runId &&
				!input.runIdPrefix &&
				!input.runIds &&
				!input.offset,
			signal: input.signal,
		},
	);
	if (pages)
		return mergeLogStoreRows(pages, {
			compare: input.order ? compareCreatedAtId(input.order) : undefined,
			limit: input.limit,
			offset: input.offset,
		});
	input.signal?.throwIfAborted();
	const order =
		input.order === "asc" ? asc : input.order === "desc" ? desc : null;
	const runScoped = Boolean(input.runId || input.runIds) && !input.runIdPrefix;
	const useRunKindIndex =
		runScoped && Boolean(input.kinds) && !order && coreStore(db) === "d1";
	const conditions = [
		...(input.organizationId
			? [
					runScoped && coreStore(db) === "d1"
						? unindexedOrganizationId(input.organizationId)
						: eq(tediRuntimeEvents.organizationId, input.organizationId),
				]
			: []),
		eq(tediRuntimeEvents.tediId, input.tediId),
		...(input.runIds
			? [anyIds(db, tediRuntimeEvents.runId, [...new Set(input.runIds)])]
			: input.runId
				? [eq(tediRuntimeEvents.runId, input.runId)]
				: []),
		...(input.runIdPrefix
			? [likeText(db, tediRuntimeEvents.runId, `${input.runIdPrefix}%`)]
			: []),
		...(input.kinds
			? [
					runScoped && coreStore(db) === "d1" && !useRunKindIndex
						? unindexedKindIn(input.kinds)
						: // bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
							inArray(tediRuntimeEvents.kind, input.kinds),
				]
			: []),
		...(input.since ? [gte(tediRuntimeEvents.createdAt, input.since)] : []),
	];
	const source = useRunKindIndex
		? sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_run_kind_created`
		: input.runIds && coreStore(db) === "d1"
			? sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_run_created`
			: undefined;
	const columns = getColumns(tediRuntimeEvents);
	// A raw INDEXED BY source needs SQL projections, with the column decoders
	// retained so JSON and numeric fields keep their row contract.
	const projection = Object.fromEntries(
		Object.entries(columns).map(([key, column]) => [
			key,
			sql`${column}`.mapWith(column).as(column.name),
		]),
	) as {
		[K in keyof TediRuntimeEventRow]: SQL.Aliased<TediRuntimeEventRow[K]>;
	};
	const base = db
		.select(source ? projection : columns)
		.from(source ?? tediRuntimeEvents)
		.where(and(...conditions));
	const query = order
		? base.orderBy(
				order(tediRuntimeEvents.createdAt),
				order(tediRuntimeEvents.id),
			)
		: base;
	if (input.limit !== undefined && input.offset)
		return query.limit(input.limit).offset(input.offset);
	if (input.limit !== undefined) return query.limit(input.limit);
	if (input.offset)
		return coreStore(db) === "postgres"
			? query.offset(input.offset)
			: query.limit(-1).offset(input.offset);
	return query;
}

export async function hasTediRuntimeEvent(
	db: DbQueryClient,
	input: {
		tediId: string;
		runId: string;
		kinds: readonly TediRuntimeEventKind[];
	} & TenantScope,
): Promise<boolean> {
	const { organizationId } = normalizeTenantScope(input);
	if (input.kinds.length === 0) return false;

	const read = async (store: DbQueryClient) => {
		const events = coreTable(store, d1TediRuntimeEvents);
		// This D1 index covers the tenant predicate and the projected ID.
		const source =
			coreStore(store) === "d1"
				? sql`${events} INDEXED BY idx_tedi_runtime_events_org_run_kind_cursor`
				: events;
		const [row] = await store
			.select({ id: sql<string>`${events.id}` })
			.from(source)
			.where(
				and(
					eq(events.organizationId, organizationId),
					eq(events.tediId, input.tediId),
					eq(events.runId, input.runId),
					// bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
					inArray(events.kind, input.kinds),
				),
			)
			.limit(1);
		return row !== undefined;
	};
	const matches = await readLogStores(db, read);
	return matches?.some(Boolean) ?? read(db);
}

export async function countTediRuntimeEvents(
	db: DbQueryClient,
	input: {
		organizationId: string;
		tediId: string;
		runId: string;
	} & TenantScope,
): Promise<number> {
	const tediRuntimeEvents = coreTable(db, d1TediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	return db.$count(
		tediRuntimeEvents,
		and(
			eq(tediRuntimeEvents.organizationId, input.organizationId),
			eq(tediRuntimeEvents.tediId, input.tediId),
			eq(tediRuntimeEvents.runId, input.runId),
		),
	);
}
