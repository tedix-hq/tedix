import {
	type SQL,
	type SQLWrapper,
	and,
	asc,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	lt,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../client";
import { getLogStores } from "../log-stores";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore } from "../core-store/dialect";
import { tediRuntimeEvents as schemaTediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { findLogArchiveRow } from "../utils/log-archive";
import {
	compareCreatedAtId,
	mergeLogStoreRows,
	overlappingLogPartitions,
	readFilteredArchiveRows,
	readLogStoresAndArchives,
} from "../utils/log-store";
import { D1_RETENTION_TABLES, d1RetentionCutoff } from "./d1-retention";
import type { DbQueryClient } from "../query-client";

export type TediRuntimeEventRow = typeof schemaTediRuntimeEvents.$inferSelect;
export type TediRuntimeEventInsert =
	typeof schemaTediRuntimeEvents.$inferInsert;
export type TediRuntimeEventKind = TediRuntimeEventInsert["kind"];
export type TediRuntimeEventCursor = Pick<
	TediRuntimeEventRow,
	"createdAt" | "id"
>;

export function runtimeRowsBefore(
	table: { createdAt: SQLWrapper; id: SQLWrapper },
	before: TediRuntimeEventCursor | string | undefined,
): SQL | undefined {
	if (!before) return undefined;
	if (typeof before === "string") return lt(table.createdAt, before);
	return sql`(${table.createdAt}, ${table.id}) < (${before.createdAt}, ${before.id})`;
}

/**
 * The Postgres primary when it alone holds every event at or after `since`.
 * Retention only moves events strictly older than its cutoff, so a recent
 * window never needs the historical D1 partitions, even on a cold isolate.
 */
export function recentTediRuntimeEventPrimary(
	db: DbQueryClient,
	since: string | undefined,
): DbQueryClient | undefined {
	const stores = getLogStores(db);
	if (!stores || !since || coreStore(db) !== "postgres") return undefined;
	if (!Number.isFinite(Date.parse(since))) return undefined;
	const retention = D1_RETENTION_TABLES.tedi_runtime_events!;
	const cutoff = d1RetentionCutoff(
		retention,
		new Date(),
		retention.minKeepDays,
	);
	return since >= cutoff ? stores.main : undefined;
}

export async function insertTediRuntimeEvent(
	db: DbClient,
	input: TediRuntimeEventInsert & TenantScope,
): Promise<TediRuntimeEventRow | null> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	const metadataTraceId = input.runtimeMetadata?.traceId;
	const [row] = await db
		.insert(tediRuntimeEvents)
		.values({
			...input,
			traceId:
				input.traceId ??
				(typeof metadataTraceId === "string" ? metadataTraceId : undefined),
		})
		.onConflictDoNothing({ target: tediRuntimeEvents.id })
		.returning();
	return row ?? null;
}

export async function getTediRuntimeEventById(
	db: DbClient,
	scope: TenantScope & { tediId?: string },
	id: string,
	/** Callers that only need events created at or after this time skip historical storage on a miss. */
	options: { since?: string } = {},
): Promise<TediRuntimeEventRow | null> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const read = (store: DbQueryClient) => {
		const tediRuntimeEvents = coreTable(store, schemaTediRuntimeEvents);
		return store
			.select()
			.from(tediRuntimeEvents)
			.where(
				and(
					eq(tediRuntimeEvents.id, id),
					eq(tediRuntimeEvents.organizationId, scope.organizationId),
					scope.tediId ? eq(tediRuntimeEvents.tediId, scope.tediId) : undefined,
				),
			)
			.limit(1);
	};
	const stores = getLogStores(db);
	// Idempotency checks usually find the row in the primary; only a miss
	// needs every historical partition.
	const primary = (await read(stores?.main ?? db))[0];
	if (primary) return primary;
	if (recentTediRuntimeEventPrimary(db, options.since)) return null;
	if (stores) {
		const partitions = await overlappingLogPartitions(stores.partitions, {});
		const found = (await Promise.all(partitions.map(read))).flat()[0];
		if (found) return found;
	}
	return (
		(await findLogArchiveRow<TediRuntimeEventRow>(
			getLogStores(db)?.archives ?? [],
			{ table: "tedi_runtime_events", ownerId: scope.organizationId },
			(row) => row.id === id && (!scope.tediId || row.tediId === scope.tediId),
		)) ?? null
	);
}

export async function updateTediRuntimeEventPayload(
	db: DbClient,
	input: {
		id: string;
		payload: TediRuntimeEventInsert["payload"];
	} & TenantScope,
): Promise<TediRuntimeEventRow | null> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	const [row] = await db
		.update(tediRuntimeEvents)
		.set({ payload: input.payload })
		.where(
			and(
				eq(tediRuntimeEvents.id, input.id),
				eq(tediRuntimeEvents.organizationId, input.organizationId),
			),
		)
		.returning();
	return row ?? null;
}

export const MAX_TEDI_RUNTIME_EVENT_READ_LIMIT = 1_000;

export async function listTediRuntimeEventsForRouter(
	db: DbQueryClient,
	input: {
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
	} & TenantScope,
): Promise<TediRuntimeEventRow[]> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	if (input.runIds?.length === 0 || input.kinds?.length === 0) return [];
	const requestedLimit = Math.trunc(input.limit ?? 500);
	const limit = Math.min(
		Math.max(1, Number.isNaN(requestedLimit) ? 500 : requestedLimit),
		MAX_TEDI_RUNTIME_EVENT_READ_LIMIT,
	);
	const stores = getLogStores(db);
	let primaryPage: TediRuntimeEventRow[] | undefined;
	const newestEvent = limit === 1 && input.order === "desc" && !!input.kind;
	if (stores && coreStore(db) === "postgres" && (input.since || newestEvent)) {
		const recentPrimary = recentTediRuntimeEventPrimary(db, input.since);
		if (recentPrimary)
			return listTediRuntimeEventsForRouter(recentPrimary, input);
		const retention = D1_RETENTION_TABLES.tedi_runtime_events!;
		const cutoff = d1RetentionCutoff(
			retention,
			new Date(),
			retention.minKeepDays,
		);
		if (newestEvent) {
			primaryPage = await listTediRuntimeEventsForRouter(stores.main, input);
			// A match inside the retention window is newer than anything
			// moved to historical storage. Misses still need the full lookup.
			if (primaryPage[0] && primaryPage[0].createdAt >= cutoff) {
				return primaryPage;
			}
		}
	}
	// Both stores and archives apply the same `before` cursor; the merged set is re-limited.
	const pages = await readLogStoresAndArchives(
		db,
		async (store) =>
			store === stores?.main && primaryPage
				? primaryPage
				: listTediRuntimeEventsForRouter(store, input),
		{
			to: input.before?.createdAt,
			from: input.since,
			cachedRangesOnly:
				!!input.runId ||
				!!input.runIds ||
				(limit === 1 && !!input.conversationId && !!input.kind),
			signal: input.signal,
			readArchive: (source) =>
				readFilteredArchiveRows<TediRuntimeEventRow>(
					source,
					{
						table: "tedi_runtime_events",
						ownerId: input.organizationId,
						from: input.since,
						to: input.before?.createdAt,
						cursor: input.before
							? `${input.before.createdAt}\u0000${input.before.id}`
							: undefined,
						limit,
						order: input.order ?? "desc",
					},
					(row) =>
						row.tediId === input.tediId &&
						(!input.conversationId ||
							row.conversationId === input.conversationId) &&
						(!input.runId || row.runId === input.runId) &&
						(!input.runIds ||
							(row.runId !== null && input.runIds.includes(row.runId))) &&
						(!input.kind || row.kind === input.kind) &&
						(!input.kinds || input.kinds.includes(row.kind)),
					input.signal,
				),
		},
	);
	if (pages)
		return mergeLogStoreRows(pages, {
			compare: input.order ? compareCreatedAtId(input.order) : undefined,
			limit,
		});
	input.signal?.throwIfAborted();
	// D1 can choose a broad tedi/kind or organization scan when ORDER BY and
	// LIMIT dominate the estimate. Pin the selective prefix for scoped reads.
	let source: typeof tediRuntimeEvents | SQL = tediRuntimeEvents;
	if (coreStore(db) === "d1") {
		if (input.runId && input.kind && input.order) {
			source = sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_org_run_kind_cursor`;
		} else if (input.runId || input.runIds) {
			source =
				input.kind || (input.kinds && !input.order)
					? sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_run_kind_created`
					: sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_run_created`;
		} else if (input.conversationId && input.kind) {
			source = sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_conversation_kind_cursor`;
		}
	}
	const conditions = [
		eq(tediRuntimeEvents.organizationId, input.organizationId),
		eq(tediRuntimeEvents.tediId, input.tediId),
		...(input.conversationId
			? [eq(tediRuntimeEvents.conversationId, input.conversationId)]
			: []),
		...(input.runId ? [eq(tediRuntimeEvents.runId, input.runId)] : []),
		...(input.runIds
			? [anyIds(db, tediRuntimeEvents.runId, [...new Set(input.runIds)])]
			: []),
		...(input.kind ? [eq(tediRuntimeEvents.kind, input.kind)] : []),
		...(input.kinds
			? [
					// bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
					inArray(tediRuntimeEvents.kind, input.kinds),
				]
			: []),
		...(input.since ? [gte(tediRuntimeEvents.createdAt, input.since)] : []),
		...(input.before
			? [runtimeRowsBefore(tediRuntimeEvents, input.before)]
			: []),
	];
	const base = db
		.select(
			Object.fromEntries(
				Object.entries(getColumns(tediRuntimeEvents)).map(([key, column]) => [
					key,
					sql`${column}`.mapWith(column),
				]),
			) as {
				[Key in keyof TediRuntimeEventRow]: SQL<TediRuntimeEventRow[Key]>;
			},
		)
		.from(source)
		.where(and(...conditions));
	const ordered =
		input.order === "asc"
			? base.orderBy(
					asc(tediRuntimeEvents.createdAt),
					asc(tediRuntimeEvents.id),
				)
			: input.order === "desc"
				? base.orderBy(
						desc(tediRuntimeEvents.createdAt),
						desc(tediRuntimeEvents.id),
					)
				: base;
	return ordered.limit(limit);
}
