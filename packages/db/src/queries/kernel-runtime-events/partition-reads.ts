/**
 * Runtime events that retention moved to the SQLite log partitions. Each reader
 * applies the same filters, cursor and limit as its Postgres counterpart; the
 * caller merges the pages.
 */
import {
	and,
	asc,
	desc,
	eq,
	getColumns,
	gte,
	inArray,
	isNull,
	lt,
	lte,
	or,
	type SQL,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { TediRuntimeEventKind } from "../../schema/cognitive-runtime-enums";
import {
	kernelRuntimeEvents,
	type KernelRuntimeEvent,
	tediRuntimeEvents,
} from "../../schema/runtime-event-ledgers";
import {
	unindexedKindIn,
	unindexedOrganizationId,
} from "../../utils/tedi-runtime-event-predicates";
import type { KernelMessageSearch } from "./message-search";
import { literalPrefixRange } from "../../utils/literal-prefix";

export type KernelRuntimeEventFilter = {
	organizationId?: string;
	conversationId?: string;
	delegatedTediId?: string;
	messageSearch?: KernelMessageSearch;
	runId?: string;
	runIdNull?: boolean;
	id?: string;
	kind?: TediRuntimeEventKind;
	kinds?: readonly TediRuntimeEventKind[];
	createdBefore?: string;
	createdBeforeId?: string;
	order?: "asc" | "desc";
	limit?: number;
};

function messageSearchConditions(search: KernelMessageSearch) {
	const { delta, payload, conversationId } = kernelRuntimeEvents;
	const text = sql`coalesce(${delta}, json_extract(${payload}, '$.content'), json_extract(${payload}, '$.text'), json_extract(${payload}, '$.message.content'), '')`;
	const query = search.query.replace(/[A-Z]/g, (char) => char.toLowerCase());
	return [
		sql`${conversationId} IN (SELECT value FROM json_each(${JSON.stringify(search.conversationIds)}))`,
		sql`instr(lower(${text}), ${query}) > 0`,
	];
}

export function listPartitionKernelRuntimeEvents(
	partition: DbQueryClient,
	input: KernelRuntimeEventFilter,
): Promise<KernelRuntimeEvent[]> {
	const { createdBefore, createdBeforeId } = input;
	const { id, createdAt } = kernelRuntimeEvents;
	const order =
		input.order === "asc" ? asc : input.order === "desc" ? desc : null;
	const base = partition
		.select()
		.from(kernelRuntimeEvents)
		.where(
			and(
				input.organizationId
					? eq(kernelRuntimeEvents.organizationId, input.organizationId)
					: undefined,
				input.conversationId
					? eq(kernelRuntimeEvents.conversationId, input.conversationId)
					: undefined,
				input.delegatedTediId
					? eq(kernelRuntimeEvents.delegatedTediId, input.delegatedTediId)
					: undefined,
				input.runId
					? eq(kernelRuntimeEvents.runId, input.runId)
					: input.runIdNull
						? isNull(kernelRuntimeEvents.runId)
						: undefined,
				...(input.messageSearch
					? messageSearchConditions(input.messageSearch)
					: []),
				input.id ? eq(id, input.id) : undefined,
				input.kind ? eq(kernelRuntimeEvents.kind, input.kind) : undefined,
				// bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
				input.kinds
					? inArray(kernelRuntimeEvents.kind, input.kinds)
					: undefined,
				createdBefore
					? createdBeforeId === undefined
						? lt(createdAt, createdBefore)
						: and(
								// Keep an indexable time bound even when there are ties.
								lte(createdAt, createdBefore),
								or(lt(createdAt, createdBefore), lt(id, createdBeforeId)),
							)
					: undefined,
			),
		);
	const query = order ? base.orderBy(order(createdAt), order(id)) : base;
	return input.limit === undefined ? query : query.limit(input.limit);
}

export async function getPartitionKernelRuntimeEventById(
	partition: DbQueryClient,
	organizationId: string,
	eventId: string,
): Promise<KernelRuntimeEvent | undefined> {
	const [row] = await partition
		.select()
		.from(kernelRuntimeEvents)
		.where(
			and(
				eq(kernelRuntimeEvents.organizationId, organizationId),
				eq(kernelRuntimeEvents.id, eventId),
			),
		)
		.limit(1);
	return row;
}

export async function readPartitionAssistantReply(
	partition: DbQueryClient,
	input: {
		organizationId: string;
		conversationId: string;
		runId: string;
		messageId: string;
	},
	cutoff: string,
): Promise<{ id: string; createdAt: string } | undefined> {
	const { id, createdAt, organizationId, runId, conversationId, messageId } =
		kernelRuntimeEvents;
	// Use the object-row read so slow-query logs include the actual rows read.
	// Keep the event cursor's text ordering for legacy timestamps and ties.
	const row = await partition.get<{ id: string; createdAt: string }>(sql`
		SELECT ${id}, ${createdAt} AS "createdAt"
		FROM ${kernelRuntimeEvents} INDEXED BY idx_kernel_runtime_events_assistant_reply_lookup
		WHERE ${and(
			eq(organizationId, input.organizationId),
			eq(runId, input.runId),
			eq(conversationId, input.conversationId),
			eq(messageId, input.messageId),
		)}
			AND ${kernelRuntimeEvents.assistantReplyJulian} >= julianday(${cutoff})
		ORDER BY ${createdAt} DESC, ${id} DESC LIMIT 1
	`);
	return row ?? undefined;
}

export type TediRuntimeEventFilter = {
	organizationId?: string;
	tediId: string;
	runId?: string;
	runIds?: string[];
	runIdPrefix?: string;
	kinds?: readonly TediRuntimeEventKind[];
	since?: string;
	order?: "asc" | "desc";
	limit?: number;
};

export function listPartitionTediEvents(
	partition: DbQueryClient,
	input: TediRuntimeEventFilter,
): Promise<(typeof tediRuntimeEvents.$inferSelect)[]> {
	const order =
		input.order === "asc" ? asc : input.order === "desc" ? desc : null;
	const runScoped = Boolean(input.runId || input.runIds) && !input.runIdPrefix;
	const useRunKindIndex = runScoped && Boolean(input.kinds) && !order;
	const source =
		input.runIdPrefix && input.organizationId
			? sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_org_run_kind_cursor`
			: useRunKindIndex
				? sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_run_kind_created`
				: input.runIds || input.runIdPrefix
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
		[K in keyof typeof tediRuntimeEvents.$inferSelect]: SQL.Aliased<
			(typeof tediRuntimeEvents.$inferSelect)[K]
		>;
	};
	const base = partition
		.select(source ? projection : columns)
		.from(source ?? tediRuntimeEvents)
		.where(
			and(
				input.organizationId
					? runScoped
						? unindexedOrganizationId(input.organizationId)
						: eq(tediRuntimeEvents.organizationId, input.organizationId)
					: undefined,
				eq(tediRuntimeEvents.tediId, input.tediId),
				input.runIds
					? sql`${tediRuntimeEvents.runId} IN (SELECT value FROM json_each(${JSON.stringify([...new Set(input.runIds)])}))`
					: input.runId
						? eq(tediRuntimeEvents.runId, input.runId)
						: undefined,
				input.runIdPrefix
					? literalPrefixRange(tediRuntimeEvents.runId, input.runIdPrefix)
					: undefined,
				input.kinds
					? runScoped && !useRunKindIndex
						? unindexedKindIn(input.kinds)
						: // bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
							inArray(tediRuntimeEvents.kind, input.kinds)
					: undefined,
				input.since ? gte(tediRuntimeEvents.createdAt, input.since) : undefined,
			),
		);
	const query = order
		? base.orderBy(
				order(tediRuntimeEvents.createdAt),
				order(tediRuntimeEvents.id),
			)
		: base;
	return input.limit === undefined ? query : query.limit(input.limit);
}

export async function hasPartitionTediEvent(
	partition: DbQueryClient,
	input: {
		organizationId: string;
		tediId: string;
		runId: string;
		kinds: readonly TediRuntimeEventKind[];
	},
): Promise<boolean> {
	// This index covers the tenant predicate and the projected ID.
	const [row] = await partition
		.select({ id: sql<string>`${tediRuntimeEvents.id}` })
		.from(
			sql`${tediRuntimeEvents} INDEXED BY idx_tedi_runtime_events_org_run_kind_cursor`,
		)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				eq(tediRuntimeEvents.runId, input.runId),
				// bound-params: kinds is a subset of the closed TediRuntimeEventKind enum
				inArray(tediRuntimeEvents.kind, input.kinds),
			),
		)
		.limit(1);
	return row !== undefined;
}

export async function readPartitionOpeningTurns(
	partition: DbQueryClient,
	organizationId: string,
	conversations: readonly [
		{ conversationId: string; createdAt: string },
		...{ conversationId: string; createdAt: string }[],
	],
) {
	const { payload } = kernelRuntimeEvents;
	const statement = ({
		conversationId,
		createdAt,
	}: (typeof conversations)[number]) =>
		partition
			.select({
				id: kernelRuntimeEvents.id,
				conversationId: kernelRuntimeEvents.conversationId,
				createdAt: kernelRuntimeEvents.createdAt,
				origin: sql`json_extract(${payload}, '$.origin')`.as("origin"),
				authorType: sql`json_extract(${payload}, '$.author.type')`.as(
					"author_type",
				),
				authorId: sql`json_extract(${payload}, '$.author.id')`.as("author_id"),
			})
			.from(kernelRuntimeEvents)
			.where(
				and(
					eq(kernelRuntimeEvents.organizationId, organizationId),
					eq(kernelRuntimeEvents.conversationId, conversationId),
					lte(kernelRuntimeEvents.createdAt, createdAt),
					eq(kernelRuntimeEvents.kind, "message.received"),
					sql`json_extract(${payload}, '$.role') = 'user'`,
				),
			)
			.orderBy(asc(kernelRuntimeEvents.createdAt))
			.limit(2);
	const [first, ...rest] = conversations;
	return (
		await partition.batch([statement(first), ...rest.map(statement)])
	).flat();
}
