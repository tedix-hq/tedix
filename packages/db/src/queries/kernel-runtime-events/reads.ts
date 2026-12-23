import {
	and,
	asc,
	desc,
	eq,
	inArray,
	isNull,
	lt,
	lte,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	kernelRuntimeEvents as d1KernelRuntimeEvents,
	type KernelRuntimeEvent,
} from "../../schema/runtime-event-ledgers";
import { type TediRuntimeEventKind } from "../../schema/cognitive-runtime-enums";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	compareCreatedAtId,
	compareLogText,
	mergeLogStoreRows,
	readFilteredArchiveRows,
	readLogStoresAndArchives,
} from "../../utils/log-store";
import {
	assertMessageSearchBatch,
	buildArchivedMessageMatcher,
	type KernelMessageSearch,
	messageSearchConditions,
} from "./message-search";

export async function listKernelRuntimeEvents(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		conversationId?: string;
		messageSearch?: KernelMessageSearch;
		runId?: string;
		/**
		 * Select only events that carry NO run id (the conversation-scoped
		 * overlay lane). Ignored when `runId` is set.
		 */
		runIdNull?: boolean;
		id?: string;
		kind?: TediRuntimeEventKind;
		kinds?: readonly TediRuntimeEventKind[];
		createdBefore?: string;
		/** Include ties at createdBefore only when their event ID is below this ID. */
		createdBeforeId?: string;
		order?: "asc" | "desc";
		limit?: number;
		offset?: number;
	} & TenantScope,
): Promise<KernelRuntimeEvent[]> {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	if (input.messageSearch) assertMessageSearchBatch(input.messageSearch);
	if (input.kinds?.length === 0) return [];
	const { createdBefore, createdBeforeId } = input;
	// Archive ranges have an exclusive upper bound on this text column.
	// Include the boundary timestamp in the scan and filter ties by ID below.
	const archiveTo =
		createdBefore && createdBeforeId !== undefined
			? `${createdBefore}\u0001`
			: createdBefore;
	// Rows older than the retention keep window live in the logs database or R2 archive.
	// Each store applies the same filters; offset applies to the merged set.
	const pages = await readLogStoresAndArchives(
		db,
		(store) =>
			listKernelRuntimeEvents(store, {
				...input,
				limit:
					input.limit === undefined
						? undefined
						: input.limit + (input.offset ?? 0),
				offset: undefined,
			}),
		{
			to: createdBefore,
			readArchive: async (source) => {
				if (!input.organizationId) return [];
				const matchesMessage = input.messageSearch
					? buildArchivedMessageMatcher(input.messageSearch)
					: undefined;
				const archiveLimit = (input.limit ?? 1000) + (input.offset ?? 0);
				return readFilteredArchiveRows<KernelRuntimeEvent>(
					source,
					{
						table: "kernel_runtime_events",
						ownerId: input.organizationId,
						to: archiveTo,
						limit: input.id ? Math.min(archiveLimit, 1) : archiveLimit,
						order: input.order ?? "desc",
					},
					(row) => {
						if (
							input.conversationId &&
							row.conversationId !== input.conversationId
						)
							return false;
						if (input.runId && row.runId !== input.runId) return false;
						if (!input.runId && input.runIdNull && row.runId !== null)
							return false;
						if (input.id && row.id !== input.id) return false;
						if (input.kind && row.kind !== input.kind) return false;
						if (input.kinds && !input.kinds.includes(row.kind)) return false;
						if (
							createdBefore &&
							(row.createdAt > createdBefore ||
								(row.createdAt === createdBefore &&
									(createdBeforeId === undefined ||
										compareLogText(row.id, createdBeforeId) >= 0)))
						)
							return false;
						return matchesMessage?.(row) ?? true;
					},
				);
			},
		},
	);
	if (pages)
		return mergeLogStoreRows(pages, {
			compare: input.order
				? compareCreatedAtId(input.order, compareLogText)
				: undefined,
			limit: input.limit,
			offset: input.offset,
		});
	// Match SQLite's binary ID ordering in Postgres and the archive.
	const eventId =
		coreStore(db) === "postgres"
			? sql`${kernelRuntimeEvents.id} collate "C"`
			: sql`${kernelRuntimeEvents.id}`;
	const conditions = [
		...(input.organizationId
			? [eq(kernelRuntimeEvents.organizationId, input.organizationId)]
			: []),
		...(input.conversationId
			? [eq(kernelRuntimeEvents.conversationId, input.conversationId)]
			: []),
		...(input.runId
			? [eq(kernelRuntimeEvents.runId, input.runId)]
			: input.runIdNull
				? [isNull(kernelRuntimeEvents.runId)]
				: []),
		...(input.messageSearch
			? messageSearchConditions(db, kernelRuntimeEvents, input.messageSearch)
			: []),
		...(input.id ? [eq(kernelRuntimeEvents.id, input.id)] : []),
		...(input.kind ? [eq(kernelRuntimeEvents.kind, input.kind)] : []),
		// bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
		...(input.kinds ? [inArray(kernelRuntimeEvents.kind, input.kinds)] : []),
		...(createdBefore
			? [
					createdBeforeId === undefined
						? lt(kernelRuntimeEvents.createdAt, createdBefore)
						: and(
								// Keep an indexable time bound even when there are ties.
								lte(kernelRuntimeEvents.createdAt, createdBefore),
								or(
									lt(kernelRuntimeEvents.createdAt, createdBefore),
									lt(eventId, createdBeforeId),
								),
							),
				]
			: []),
	];
	const order =
		input.order === "asc" ? asc : input.order === "desc" ? desc : null;
	const base = db
		.select()
		.from(kernelRuntimeEvents)
		.where(and(...conditions));
	const query = order
		? base.orderBy(order(kernelRuntimeEvents.createdAt), order(eventId))
		: base;
	if (input.limit !== undefined && input.offset) {
		return query.limit(input.limit).offset(input.offset);
	}
	if (input.limit !== undefined) return query.limit(input.limit);
	if (input.offset)
		return coreStore(db) === "postgres"
			? query.offset(input.offset)
			: query.limit(-1).offset(input.offset);
	return query;
}
