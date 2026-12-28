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
import type { DbQueryClient } from "../../query-client";
import {
	KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS,
	type KernelRuntimeEvent,
} from "../../schema/runtime-event-ledgers";
import { kernelRuntimeEvents } from "../../schema-pg/tables/kernel";
import { getLogStores } from "../../log-stores";
import { type TediRuntimeEventKind } from "../../schema/cognitive-runtime-enums";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	archiveColumnFilter,
	compareCreatedAtId,
	compareLogText,
	mergeLogStoreRows,
	readArchivedLogRows,
	readLogStoresAndArchives,
} from "../../utils/log-store";
import {
	assertMessageSearchBatch,
	buildArchivedMessageMatcher,
	type KernelMessageSearch,
	messageSearchConditions,
} from "./message-search";
import { listPartitionKernelRuntimeEvents } from "./partition-reads";

export async function listKernelRuntimeEvents(
	db: DbQueryClient,
	input: {
		organizationId?: string;
		conversationId?: string;
		delegatedTediId?: string;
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
		/**
		 * Read the main store only. Set it when every matching row is known to
		 * be inside the keep window, as `kernelConversationStartedInKeepWindow`
		 * establishes for one conversation's run events.
		 */
		mainOnly?: boolean;
		/**
		 * For a newest-first page: return the main store's page when it is full
		 * and inside the keep window, without asking the other stores.
		 */
		recentPageFromMain?: boolean;
	} & TenantScope,
): Promise<KernelRuntimeEvent[]> {
	input = { ...input, ...normalizeTenantScope(input) };
	const stores = getLogStores(db);
	if (stores && input.mainOnly)
		return listKernelRuntimeEvents(stores.main, { ...input, mainOnly: false });
	// Newest-first page: retention moves a row out of the main store only
	// after the keep window, so when the main store alone fills the page with
	// rows inside that window, no other store holds a newer one.
	if (
		stores &&
		input.recentPageFromMain &&
		input.order === "desc" &&
		input.limit !== undefined &&
		!input.offset &&
		!input.messageSearch
	) {
		const newest = await listKernelRuntimeEvents(stores.main, {
			...input,
			recentPageFromMain: false,
		});
		const oldest = newest.at(-1);
		if (
			oldest &&
			newest.length >= input.limit &&
			Date.parse(oldest.createdAt) >=
				Date.now() - KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS * 86_400_000
		)
			return newest;
	}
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
				? listKernelRuntimeEvents(store, page)
				: listPartitionKernelRuntimeEvents(store, page);
		},
		{
			to: createdBefore,
			readArchive: async (source) => {
				if (!input.organizationId) return [];
				const matchesMessage = input.messageSearch
					? buildArchivedMessageMatcher(input.messageSearch)
					: undefined;
				return readArchivedLogRows<KernelRuntimeEvent>(
					source,
					{
						table: "kernel_runtime_events",
						ownerId: input.organizationId,
						to: archiveTo,
						limit:
							input.limit === undefined
								? undefined
								: input.limit + (input.offset ?? 0),
						order: input.order,
						filters: {
							...archiveColumnFilter("id", input.id),
							...archiveColumnFilter("run_id", input.runId),
							...archiveColumnFilter(
								"conversation_id",
								input.conversationId ?? input.messageSearch?.conversationIds,
							),
							...archiveColumnFilter("kind", input.kinds ?? input.kind),
						},
					},
					(row) => {
						if (
							input.delegatedTediId &&
							row.delegatedTediId !== input.delegatedTediId
						)
							return false;
						if (!input.runId && input.runIdNull && row.runId !== null)
							return false;
						if (input.kind && row.kind !== input.kind) return false;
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
	// Match the partitions' and archive's binary ID ordering.
	const eventId = sql`${kernelRuntimeEvents.id} collate "C"`;
	const conditions = [
		...(input.organizationId
			? [eq(kernelRuntimeEvents.organizationId, input.organizationId)]
			: []),
		...(input.conversationId
			? [eq(kernelRuntimeEvents.conversationId, input.conversationId)]
			: []),
		...(input.delegatedTediId
			? [eq(kernelRuntimeEvents.delegatedTediId, input.delegatedTediId)]
			: []),
		...(input.runId
			? [eq(kernelRuntimeEvents.runId, input.runId)]
			: input.runIdNull
				? [isNull(kernelRuntimeEvents.runId)]
				: []),
		...(input.messageSearch
			? messageSearchConditions(input.messageSearch)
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
	if (input.offset) return query.offset(input.offset);
	return query;
}
