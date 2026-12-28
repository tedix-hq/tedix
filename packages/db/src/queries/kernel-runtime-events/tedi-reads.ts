import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import { anyIds } from "../../core-store/pg-sql";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import { type TediRuntimeEventKind } from "../../schema/cognitive-runtime-enums";
import { tediRuntimeEvents } from "../../schema-pg/tables/tedis";
import { recentTediRuntimeEventPrimary } from "../tedi-runtime-event-writes";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	archiveColumnFilter,
	compareCreatedAtId,
	mergeLogStoreRows,
	readArchivedLogRows,
	readLogStores,
	readLogStoresAndArchives,
} from "../../utils/log-store";
import { findLogArchiveRow } from "../../utils/log-archive";
import {
	hasPartitionTediEvent,
	listPartitionTediEvents,
} from "./partition-reads";

export type TediRuntimeEventRow = typeof tediRuntimeEvents.$inferSelect;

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
	input = { ...input, ...normalizeTenantScope(input) };
	if (input.kinds?.length === 0) return [];
	if (input.runIds?.length === 0) return [];
	const recentPrimary = recentTediRuntimeEventPrimary(db, input.since);
	if (recentPrimary) return listTediRuntimeEvents(recentPrimary, input);
	const main = getLogStores(db)?.main;
	const pages = await readLogStoresAndArchives(
		db,
		(store) => {
			const page = {
				...input,
				limit:
					input.limit === undefined
						? undefined
						: input.limit + (input.offset ?? 0),
				offset: undefined,
			};
			return store === main
				? listTediRuntimeEvents(store, page)
				: listPartitionTediEvents(store, page);
		},
		{
			from: input.since,
			cachedRangesOnly:
				input.limit === 1 &&
				!!input.runId &&
				!input.runIdPrefix &&
				!input.runIds &&
				!input.offset,
			signal: input.signal,
			readArchive: async (source) => {
				if (!input.organizationId) return [];
				const { runIdPrefix } = input;
				return readArchivedLogRows<TediRuntimeEventRow>(
					source,
					{
						table: "tedi_runtime_events",
						ownerId: input.organizationId,
						from: input.since,
						limit:
							input.limit === undefined
								? undefined
								: input.limit + (input.offset ?? 0),
						order: input.order,
						filters: {
							...archiveColumnFilter("tedi_id", input.tediId),
							...archiveColumnFilter("run_id", input.runIds ?? input.runId),
							...archiveColumnFilter("kind", input.kinds),
						},
					},
					(row) =>
						!runIdPrefix || (row.runId?.startsWith(runIdPrefix) ?? false),
					input.signal,
				);
			},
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
	const conditions = [
		...(input.organizationId
			? [eq(tediRuntimeEvents.organizationId, input.organizationId)]
			: []),
		eq(tediRuntimeEvents.tediId, input.tediId),
		...(input.runIds
			? [anyIds(tediRuntimeEvents.runId, [...new Set(input.runIds)])]
			: input.runId
				? [eq(tediRuntimeEvents.runId, input.runId)]
				: []),
		...(input.runIdPrefix
			? [sql`starts_with(${tediRuntimeEvents.runId}, ${input.runIdPrefix})`]
			: []),
		// bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
		...(input.kinds ? [inArray(tediRuntimeEvents.kind, input.kinds)] : []),
		...(input.since ? [gte(tediRuntimeEvents.createdAt, input.since)] : []),
	];
	const base = db
		.select()
		.from(tediRuntimeEvents)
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
	if (input.offset) return query.offset(input.offset);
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

	const scope = { ...input, organizationId };
	const read = async (store: DbQueryClient) => {
		const [row] = await store
			.select({ id: tediRuntimeEvents.id })
			.from(tediRuntimeEvents)
			.where(
				and(
					eq(tediRuntimeEvents.organizationId, organizationId),
					eq(tediRuntimeEvents.tediId, input.tediId),
					eq(tediRuntimeEvents.runId, input.runId),
					// bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
					inArray(tediRuntimeEvents.kind, input.kinds),
				),
			)
			.limit(1);
		return row !== undefined;
	};
	const main = getLogStores(db)?.main;
	const matches = await readLogStores(db, (store) =>
		store === main ? read(store) : hasPartitionTediEvent(store, scope),
	);
	if (!matches) return read(db);
	return (
		matches.some(Boolean) ||
		(await findLogArchiveRow<TediRuntimeEventRow>(
			getLogStores(db)?.archives ?? [],
			{ table: "tedi_runtime_events", ownerId: organizationId },
			() => true,
			{
				...archiveColumnFilter("tedi_id", input.tediId),
				...archiveColumnFilter("run_id", input.runId),
				...archiveColumnFilter("kind", input.kinds),
			},
		)) !== undefined
	);
}

export async function countTediRuntimeEvents(
	db: DbQueryClient,
	input: {
		organizationId: string;
		tediId: string;
		runId: string;
	} & TenantScope,
): Promise<number> {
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
