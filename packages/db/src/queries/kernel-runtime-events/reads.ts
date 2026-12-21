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
import { getLogStores } from "../../log-stores";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS,
	kernelRuntimeEvents as d1KernelRuntimeEvents,
	type KernelRuntimeEvent,
} from "../../schema/runtime-event-ledgers";
import { type TediRuntimeEventKind } from "../../schema/cognitive-runtime-enums";
import { type TenantScope, normalizeTenantScope } from "../../tenant-scope";
import {
	compareCreatedAtId,
	compareLogText,
	mergeLogStoreRows,
	overlappingLogPartitions,
	readFilteredArchiveRows,
	readLogStores,
	readLogStoresAndArchives,
} from "../../utils/log-store";
import { readLogPartitionUnlessMissed } from "../log-partitions";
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

export async function getKernelRuntimeEventById(
	db: DbQueryClient,
	tenantScope: TenantScope,
	id: string,
): Promise<KernelRuntimeEvent | undefined> {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const { organizationId } = normalizeTenantScope(tenantScope);
	const pages = await readLogStores(db, async (store) => {
		const row = await getKernelRuntimeEventById(store, tenantScope, id);
		return row ? [row] : [];
	});
	if (pages) return mergeLogStoreRows(pages, { limit: 1 })[0];
	const [row] = await db
		.select()
		.from(kernelRuntimeEvents)
		.where(
			and(
				eq(kernelRuntimeEvents.organizationId, organizationId),
				eq(kernelRuntimeEvents.id, id),
			),
		)
		.limit(1);
	return row;
}

type AssistantReplyLookup = {
	organizationId: string;
	conversationId: string;
	runId: string;
	messageId: string;
	/** Ignore replies created before this time, such as a prior attempt's. */
	notBefore: string;
	/** Home delivery needs any qualifying receipt, even if logs hold a later one. */
	selection?: "latest" | "prefer-main";
};

export async function findKernelRunAssistantReply(
	db: DbQueryClient,
	input: AssistantReplyLookup,
): Promise<{ id: string; createdAt: string } | undefined> {
	const notBefore = Date.parse(input.notBefore);
	if (!Number.isFinite(notBefore)) return undefined;
	const cutoff = new Date(notBefore).toISOString();
	const stores = getLogStores(db);
	if (!stores) return readAssistantReply(db, input, cutoff);
	// Kernel events are written to main. Only retention copies them to logs,
	// and its exclusive UTC-day cutoff cannot reach a reply inside this window.
	if (notBefore >= Date.now() - KERNEL_RUNTIME_EVENT_MIN_KEEP_DAYS * 86_400_000)
		return readAssistantReply(stores.main, input, cutoff);
	const preferMain = input.selection === "prefer-main";
	if (preferMain) {
		const receipt = await readAssistantReply(stores.main, input, cutoff);
		if (receipt) return receipt;
	}
	const logs = await overlappingLogPartitions(stores.partitions, {
		from: cutoff,
		cachedRangesOnly: true,
	});
	const lookup = [
		"assistant-reply",
		input.organizationId,
		input.runId,
		input.conversationId,
		input.messageId,
		cutoff,
	].join("\n");
	const pages = await Promise.all([
		...(preferMain ? [] : [readAssistantReply(stores.main, input, cutoff)]),
		// A request can wait on a missing reply for weeks; ask each sealed
		// partition once instead of waking it on every poll.
		...logs.map((store) =>
			readLogPartitionUnlessMissed(store, lookup, () =>
				readAssistantReply(store, input, cutoff),
			),
		),
	]).then((rows) => rows.map((row) => (row ? [row] : [])));
	return mergeLogStoreRows(pages, {
		compare: compareCreatedAtId("desc", compareLogText),
		limit: 1,
	})[0];
}

async function readAssistantReply(
	db: DbQueryClient,
	input: AssistantReplyLookup,
	cutoff: string,
) {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	const { id, createdAt, organizationId, runId, conversationId, messageId } =
		kernelRuntimeEvents;
	const scope = and(
		eq(organizationId, input.organizationId),
		eq(runId, input.runId),
		eq(conversationId, input.conversationId),
		eq(messageId, input.messageId),
	);
	// Keep the event cursor's text ordering for legacy timestamps and ties.
	if (coreStore(db) !== "postgres") {
		// Use D1's object-row read so slow-query logs include the actual rows read.
		const row = await db.get<{ id: string; createdAt: string }>(sql`
			SELECT ${id}, ${createdAt} AS "createdAt"
			FROM ${kernelRuntimeEvents} INDEXED BY idx_kernel_runtime_events_assistant_reply_lookup
			WHERE ${scope}
				AND ${kernelRuntimeEvents.assistantReplyJulian} >= julianday(${cutoff})
			ORDER BY ${createdAt} DESC, ${id} DESC LIMIT 1
		`);
		return row ?? undefined;
	}
	const { kind, payload } = kernelRuntimeEvents;
	const content = jsonRead(db, payload, ["content"]);
	const [row] = await db
		.select({ id, createdAt })
		.from(kernelRuntimeEvents)
		.where(
			and(
				scope,
				sql`${kind} = 'message.completed'`,
				sql`CASE WHEN pg_input_is_valid(${createdAt}, 'timestamptz') THEN ${createdAt}::timestamptz END >= ${cutoff}::timestamptz`,
				sql`${jsonRead(db, payload, ["role"])} = 'assistant'`,
				sql`${jsonType(db, payload, ["content"])} = 'string'`,
				sql`btrim(${content}, chr(32) || chr(9) || chr(10) || chr(13)) <> ''`,
			),
		)
		.orderBy(desc(createdAt), desc(sql`${id} collate "C"`))
		.limit(1);
	return row;
}

/** Count first-settlement events and title-bearing conversation updates only. */
export async function countKernelConversationTitleGuardEvents(
	db: DbQueryClient,
	input: {
		organizationId: string;
		conversationId: string;
	} & TenantScope,
): Promise<Map<TediRuntimeEventKind, number>> {
	const kernelRuntimeEvents = coreTable(db, d1KernelRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	const rows = await db
		.select({
			kind: kernelRuntimeEvents.kind,
			count: sql<number>`count(*)`,
		})
		.from(kernelRuntimeEvents)
		.where(
			and(
				eq(kernelRuntimeEvents.organizationId, input.organizationId),
				eq(kernelRuntimeEvents.conversationId, input.conversationId),
				or(
					eq(kernelRuntimeEvents.kind, "message.completed"),
					and(
						eq(kernelRuntimeEvents.kind, "conversation.updated"),
						sql`(${jsonRead(db, kernelRuntimeEvents.payload, ["conversation", "title"])} IS NOT NULL OR ${jsonRead(db, kernelRuntimeEvents.payload, ["title"])} IS NOT NULL)`,
					),
				),
			),
		)
		.groupBy(kernelRuntimeEvents.kind);
	return new Map(rows.map((row) => [row.kind, Number(row.count) || 0]));
}
