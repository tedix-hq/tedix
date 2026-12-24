import { and, asc, desc, eq, gte, inArray } from "drizzle-orm";
import { getLogStores } from "../log-stores";
import { normalizeTenantScope } from "../tenant-scope";
import {
	compareCreatedAtId,
	mergeLogStoreRows,
	readFilteredArchiveRows,
	readLogStoresAndArchives,
} from "../utils/log-store";
import { d1RetentionCutoff } from "./d1-retention";
import { D1_RETENTION_TABLES } from "./d1-retention-tables";
import type { DbQueryClient } from "../query-client";

import {
	type TediRuntimeEventQuery,
	listPartitionTediRuntimeEvents,
} from "./tedi-runtime-event-partitions";
import {
	type TediRuntimeEventRow,
	recentTediRuntimeEventPrimary,
	runtimeRowsBefore,
} from "./tedi-runtime-event-writes";
import { anyIds } from "../core-store/pg-sql";
import { tediRuntimeEvents } from "../schema-pg/core";

export const MAX_TEDI_RUNTIME_EVENT_READ_LIMIT = 1_000;

export async function listTediRuntimeEventsForRouter(
	db: DbQueryClient,
	input: TediRuntimeEventQuery,
): Promise<TediRuntimeEventRow[]> {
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
	if (stores && (input.since || newestEvent)) {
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
			store !== stores?.main
				? listPartitionTediRuntimeEvents(store, { ...input, limit })
				: (primaryPage ?? listTediRuntimeEventsForRouter(store, input)),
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
	const conditions = [
		eq(tediRuntimeEvents.organizationId, input.organizationId),
		eq(tediRuntimeEvents.tediId, input.tediId),
		...(input.conversationId
			? [eq(tediRuntimeEvents.conversationId, input.conversationId)]
			: []),
		...(input.runId ? [eq(tediRuntimeEvents.runId, input.runId)] : []),
		...(input.runIds
			? [anyIds(tediRuntimeEvents.runId, [...new Set(input.runIds)])]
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
		.select()
		.from(tediRuntimeEvents)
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
