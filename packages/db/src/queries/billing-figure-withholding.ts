/**
 * Takes billing figures out of agent runs saved before agents lost access to
 * them (Work 053c8403). A run that used a billing read is found by its tool
 * calls; its answers, and later text in the same conversation that repeats a
 * figure, are replaced in every table a member can read. Work and Home answers
 * that carried an old routing receipt or run cost lose only those figures. The
 * original row goes to `withheld_records` first, which nothing serves.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import {
	callsBillingRead,
	holdsBillingFigure,
	holdsRoutingFigures,
	ROUTING_RECEIPT_MARKERS,
	withholdBillingFigures,
	withoutQuotedReads,
	withoutRoutingFigures,
	WITHHELD_ANSWER,
} from "@tedix/api-contract/utils/withheld-billing";
import { and, asc, eq, inArray, ne, or, sql, type SQL } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { anyIds, jsonParameter } from "../core-store/pg-sql";
import { getLogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import {
	kernelRuntimeEvents as logKernelEvents,
	tediRuntimeEvents as logTediEvents,
} from "../schema/runtime-event-ledgers";
import {
	kernelRuntimeEvents,
	kernelRuntimeRuns,
	tediRuntimeEvents,
	withheldRecords,
	workspaceOutputIndex,
} from "../schema-pg/core";

/** One row per run that read figures, and per run that read a receipt. */
const READ_SOURCE = "billing_read";
const RECEIPT_SOURCE = "routing_receipt_read";
const TEDI_EVENTS = "tedi_runtime_events";
const KERNEL_EVENTS = "kernel_runtime_events";
/** Rows one page rewrites, and rows one atomic write holds. */
const PAGE_ROWS = 100;
const WRITE_ROWS = 25;
/** Rows one search page reads; each may hold a large result. */
const FIND_ROWS = 250;
const QUOTE_ROWS = 1_000;
/** JSON columns are larger, and are read whole. */
const QUOTE_JSON_ROWS = 200;
/** Each file is one object read. */
const FILE_ROWS = 20;
/** How long after a run its own notes and facts may still be written. */
const AFTER_RUN_MS = 10 * 60_000;

type Row = Record<string, JsonValue>;

/** Rows hold ISO or space-separated times; compare them in one form. */
const isoTime = (time: string) => time.replace(" ", "T");

export interface EventStore {
	/** `core` or the logs binding. */
	name: string;
	db: DbQueryClient;
}

export function eventStores(db: DbQueryClient): EventStore[] {
	return [
		{ name: "core", db },
		...(getLogStores(db)?.partitions ?? []).map(({ binding, db }) => ({
			name: binding,
			db,
		})),
	];
}

const isCore = (store: EventStore) => store.name === "core";
const tediEvents = (store: EventStore) =>
	(isCore(store)
		? tediRuntimeEvents
		: logTediEvents) as typeof tediRuntimeEvents;
const kernelEvents = (store: EventStore) =>
	(isCore(store)
		? kernelRuntimeEvents
		: logKernelEvents) as typeof kernelRuntimeEvents;

/** One bound list: a logs statement takes at most 100 parameters. */
const oneOf = (store: EventStore, column: PgColumn, ids: string[]) =>
	isCore(store)
		? anyIds(column, ids)
		: sql`${column} IN (SELECT value FROM json_each(${JSON.stringify(ids)}))`;

export interface EventCursor {
	createdAt: string;
	id: string;
}

const afterEvent = (table: typeof tediRuntimeEvents, after: EventCursor) =>
	sql`(${table.createdAt}, ${table.id}) > (${after.createdAt}, ${after.id})`;

/** What a page of tool calls, and one of their results, is searched for. */
const READ_NAMES = {
	"tool.started": [...BILLING_FIGURE_TOOLS],
	"tool.completed": ROUTING_RECEIPT_MARKERS,
};
export type ReadKind = keyof typeof READ_NAMES;

/**
 * Saves which runs read figures, from one page of a store's tool events. A page
 * has a fixed number of rows: a day of saved results overloaded a logs store.
 */
export async function recordBillingReads(
	db: DbQueryClient,
	store: EventStore,
	kind: ReadKind,
	after: EventCursor,
	now: Date,
): Promise<{ found: number; next: EventCursor | null }> {
	const table = tediEvents(store);
	const names = sql.join(
		READ_NAMES[kind].map((name) =>
			isCore(store)
				? sql`strpos(${table.payload}::text, ${name}) > 0`
				: sql`instr(${table.payload}, ${name}) > 0`,
		),
		sql` OR `,
	);
	const page = await store.db
		.select({
			id: table.id,
			organizationId: table.organizationId,
			tediId: table.tediId,
			conversationId: table.conversationId,
			runId: table.runId,
			createdAt: table.createdAt,
			payload: sql<
				string | null
			>`CASE WHEN ${names} THEN ${kind === "tool.started" ? sql`CAST(${table.payload} AS text)` : sql`'{}'`} END`.as(
				"matched_payload",
			),
		})
		.from(table)
		.where(and(eq(table.kind, kind), afterEvent(table, after)))
		.orderBy(asc(table.createdAt), asc(table.id))
		.limit(FIND_ROWS);
	const reads = new Map<string, typeof withheldRecords.$inferInsert>();
	const add = (source: string, row: Omit<(typeof page)[number], "payload">) => {
		if (!row.runId) return;
		const id = `${source}:${row.runId}`;
		const sourceCreatedAt = isoTime(row.createdAt);
		const known = reads.get(id);
		if (known && known.sourceCreatedAt <= sourceCreatedAt) return;
		reads.set(id, {
			id,
			organizationId: row.organizationId,
			tediId: row.tediId,
			conversationId: row.conversationId,
			runId: row.runId,
			source,
			sourceKey: row.runId,
			record: {},
			sourceCreatedAt,
			withheldAt: now.toISOString(),
		});
	};
	for (const { payload, ...row } of page) {
		if (payload === null) continue;
		if (kind === "tool.completed") add(RECEIPT_SOURCE, row);
		else if (callsBillingRead(JSON.parse(payload))) add(READ_SOURCE, row);
	}
	const rows = [...reads.values()];
	for (let at = 0; at < rows.length; at += PAGE_ROWS)
		await db
			.insert(withheldRecords)
			.values(rows.slice(at, at + PAGE_ROWS))
			.onConflictDoUpdate({
				target: withheldRecords.id,
				set: {
					sourceCreatedAt: sql`least(${withheldRecords.sourceCreatedAt}, excluded.source_created_at)`,
				},
			});
	const last = page.at(-1);
	return {
		found: rows.length,
		next:
			last && page.length === FIND_ROWS
				? { createdAt: last.createdAt, id: last.id }
				: null,
	};
}

export interface BillingConversation {
	/** Page key: conversations are listed in this order. */
	key: string;
	organizationId: string;
	tediId: string;
	conversationId: string;
	/** First receipt or figure read. */
	since: string;
	/** First billing read, if it had one: from then on any figure may be one. */
	figuresSince: string | null;
	/** When each run that used a billing read first did. */
	reads: Record<string, string>;
}

export async function nextBillingConversation(
	db: DbQueryClient,
	after: string,
): Promise<BillingConversation | null> {
	// A run without a conversation is listed under an empty one.
	const key = sql<string>`${withheldRecords.tediId} || ' ' || coalesce(${withheldRecords.conversationId}, '')`;
	const isRead = eq(withheldRecords.source, READ_SOURCE);
	const [row] = await db
		.select({
			key: key.as("conversation_key"),
			organizationId: sql<string>`min(${withheldRecords.organizationId})`.as(
				"conversation_org",
			),
			tediId: sql<string>`min(${withheldRecords.tediId})`.as(
				"conversation_tedi",
			),
			conversationId:
				sql<string>`coalesce(min(${withheldRecords.conversationId}), '')`.as(
					"conversation_name",
				),
			since: sql<string>`min(${withheldRecords.sourceCreatedAt})`.as("since"),
			figuresSince: sql<
				string | null
			>`min(${withheldRecords.sourceCreatedAt}) FILTER (WHERE ${isRead})`.as(
				"figures_since",
			),
			reads: sql<
				Record<string, string>
			>`coalesce(jsonb_object_agg(${withheldRecords.runId}, ${withheldRecords.sourceCreatedAt}) FILTER (WHERE ${isRead}), '{}'::jsonb)`.as(
				"reads",
			),
		})
		.from(withheldRecords)
		.where(
			and(
				inArray(withheldRecords.source, [READ_SOURCE, RECEIPT_SOURCE]),
				sql`${key} > ${after}`,
			),
		)
		.groupBy(key)
		.orderBy(key)
		.limit(1);
	return row ?? null;
}

/** Fields of an event that hold what a tool or the agent said. */
const ANSWER_FIELDS = [
	"result",
	"resultPreview",
	"error",
	"content",
	"text",
	"summary",
	"delta",
	"output",
	"answer",
];

/** Everything after a read in its own run came from, or may repeat, figures. */
function withoutAnswer(payload: Row): Row {
	const next = { ...payload };
	for (const field of ANSWER_FIELDS) {
		const value = next[field];
		if (value === undefined || !/\d/.test(JSON.stringify(value))) continue;
		next[field] =
			typeof value === "string"
				? WITHHELD_ANSWER
				: { withheld: WITHHELD_ANSWER };
	}
	return withholdBillingFigures(next);
}

interface EventText {
	kind: string;
	payload: Row | null;
	delta: string | null;
	runtimeMetadata: Row | null;
}
type EventAnswer = Omit<EventText, "kind">;

/**
 * How much of a row may be a figure: everything a run said after its own read
 * (`answer`), any amount or share later in that conversation (`text`), or only
 * what an old routing receipt carried (`receipt`).
 */
type FigureScope = "answer" | "text" | "receipt";

/** The event without figures, or null when it holds none. */
export function eventWithoutFigures(
	event: EventText,
	scope: FigureScope,
): EventAnswer | null {
	// What a person or a schedule asked is not an answer.
	if (event.kind === "message.received") return null;
	const { payload, delta, runtimeMetadata } = event;
	// Of tool results, only those with a receipt: others may hold customer costs.
	const receipt =
		!event.kind.startsWith("tool.") ||
		holdsRoutingFigures(JSON.stringify(payload));
	let next: EventAnswer = receipt
		? {
				payload: withoutRoutingFigures(payload),
				delta: withoutRoutingFigures(delta),
				runtimeMetadata,
			}
		: { payload, delta, runtimeMetadata };
	if (scope !== "receipt")
		next = {
			payload:
				scope === "answer" && event.kind !== "tool.started"
					? next.payload && withoutAnswer(next.payload)
					: withholdBillingFigures(next.payload),
			delta:
				next.delta &&
				(scope === "answer"
					? /\d/.test(next.delta)
					: holdsBillingFigure(next.delta))
					? WITHHELD_ANSWER
					: next.delta,
			runtimeMetadata: withholdBillingFigures(runtimeMetadata),
		};
	return JSON.stringify(next) ===
		JSON.stringify({ payload, delta, runtimeMetadata })
		? null
		: next;
}

interface Change {
	key: string;
	original: Row;
	createdAt: string;
	organizationId: string;
	tediId: string | null;
	conversationId: string | null;
	runId: string | null;
	/** Column values to store, with whether each is JSON. */
	set: Record<string, { value: JsonValue; json: boolean }>;
}

/** Keeps the originals, then replaces the rows. */
async function applyChanges(
	db: DbQueryClient,
	store: EventStore,
	table: string,
	changes: readonly Change[],
	now: Date,
): Promise<void> {
	const source = `${store.name}:${table}`;
	const update = ({ key, set }: Change) => sql`UPDATE ${sql.identifier(table)}
		SET ${sql.join(
			Object.entries(set).map(
				([column, { value, json }]) =>
					sql`${sql.identifier(column)} = ${
						value === null || !json
							? value
							: isCore(store)
								? jsonParameter(value)
								: JSON.stringify(value)
					}`,
			),
			sql`, `,
		)}
		WHERE id = ${key}`;
	for (let at = 0; at < changes.length; at += WRITE_ROWS) {
		const chunk = changes.slice(at, at + WRITE_ROWS);
		const keep = db
			.insert(withheldRecords)
			.values(
				chunk.map((change) => ({
					id: `${source}:${change.key}`,
					organizationId: change.organizationId,
					tediId: change.tediId,
					conversationId: change.conversationId,
					runId: change.runId,
					source,
					sourceKey: change.key,
					record: change.original,
					sourceCreatedAt: change.createdAt,
					withheldAt: now.toISOString(),
				})),
			)
			.onConflictDoNothing({ target: withheldRecords.id });
		if (isCore(store)) {
			await db.batch([keep, ...chunk.map((change) => db.run(update(change)))]);
			continue;
		}
		await keep;
		for (const change of chunk) await store.db.run(update(change));
	}
}

const eventChange = (
	row: {
		id: string;
		createdAt: string;
		organizationId: string;
		conversationId: string | null;
		runId: string | null;
	} & EventText,
	next: EventAnswer,
	tediId: string | null,
): Change => ({
	key: row.id,
	original: { ...row } as unknown as Row,
	createdAt: row.createdAt,
	organizationId: row.organizationId,
	tediId,
	conversationId: row.conversationId,
	runId: row.runId,
	set: {
		payload: { value: next.payload, json: true },
		delta: { value: next.delta, json: false },
		runtime_metadata: { value: next.runtimeMetadata, json: true },
	},
});

export interface WithholdOptions {
	now: Date;
	/** Count what is left and change nothing. */
	countOnly: boolean;
}

/** One page of a conversation's events in one store, oldest first. */
export async function withholdConversationEvents(
	db: DbQueryClient,
	store: EventStore,
	conversation: BillingConversation,
	after: EventCursor | null,
	options: WithholdOptions,
) {
	const table = tediEvents(store);
	const from = after ?? {
		// A space sorts before a T, so this includes that day in both forms.
		createdAt: conversation.since.replace("T", " "),
		id: "",
	};
	const rows = await store.db
		.select()
		.from(table)
		.where(
			and(
				eq(table.tediId, conversation.tediId),
				conversation.conversationId
					? eq(table.conversationId, conversation.conversationId)
					: oneOf(store, table.runId, Object.keys(conversation.reads)),
				// One bound: with a second one on the day, SQLite picks the index of
				// all the agent's events over the conversation's.
				afterEvent(table, from),
			),
		)
		.orderBy(asc(table.createdAt), asc(table.id))
		.limit(PAGE_ROWS);
	const changes = rows.flatMap((row) => {
		const at = isoTime(row.createdAt);
		if (at < conversation.since) return [];
		const { reads, figuresSince } = conversation;
		const readAt = row.runId ? reads[row.runId] : undefined;
		const next = eventWithoutFigures(
			row as EventText,
			readAt && at >= readAt
				? "answer"
				: figuresSince && at >= figuresSince
					? "text"
					: "receipt",
		);
		return next ? [eventChange(row, next, row.tediId)] : [];
	});
	if (!options.countOnly)
		await applyChanges(db, store, TEDI_EVENTS, changes, options.now);
	const last = rows.at(-1);
	return {
		matched: changes.length,
		next:
			last && rows.length === PAGE_ROWS
				? { createdAt: last.createdAt, id: last.id }
				: null,
	};
}

/**
 * Runs whose own words held figures: those that read them, and later runs of
 * the conversation whose reply or summary repeated one.
 */
export async function nextFigureRuns(
	db: DbQueryClient,
	after: string,
	limit = 50,
) {
	const { runId } = withheldRecords;
	return db
		.select({
			runId: sql<string>`${runId}`.as("figure_run"),
			since: sql<string>`min(${withheldRecords.sourceCreatedAt})`.as(
				"run_since",
			),
			until: sql<string>`max(${withheldRecords.sourceCreatedAt})`.as(
				"run_until",
			),
			tediId: sql<string>`min(${withheldRecords.tediId})`.as("run_tedi"),
			organizationId: sql<string>`min(${withheldRecords.organizationId})`.as(
				"run_org",
			),
			/** Whether its conversation used a billing read. */
			figures:
				sql<boolean>`bool_or(EXISTS (SELECT 1 FROM withheld_records AS read
					WHERE read.source = ${READ_SOURCE} AND read.tedi_id = ${withheldRecords.tediId}
						AND read.conversation_id IS NOT DISTINCT FROM ${withheldRecords.conversationId}))`.as(
					"run_figures",
				),
		})
		.from(withheldRecords)
		.where(
			and(
				sql`${runId} > ${after}`,
				or(
					eq(withheldRecords.source, READ_SOURCE),
					and(
						sql`${withheldRecords.source} LIKE ${`%:${TEDI_EVENTS}`}`,
						sql`${withheldRecords.record}->>'kind' IN ('message.completed', 'context.compacted')`,
					),
				),
			),
		)
		.groupBy(runId)
		.orderBy(runId)
		.limit(limit);
}

export type FigureRun = Awaited<ReturnType<typeof nextFigureRuns>>[number];

interface DerivedTable {
	table: string;
	/** Which rows came from a run. */
	where: (runs: FigureRun[]) => SQL;
	organization: string;
	created: string;
	text?: readonly string[];
	json?: readonly string[];
	/** Pointers to a stored body; without one, readers show no body. */
	pointers?: readonly string[];
}

const anyOf = (column: string, values: string[]) =>
	anyIds(sql.identifier(column) as unknown as SQL, [...new Set(values)]);

/** Rows of a run; the owner column is what each table is indexed by. */
const byRun =
	(column: string, owner?: "tedi_id" | "organization_id") =>
	(runs: FigureRun[]) => {
		const rows = anyOf(
			column,
			runs.map(({ runId }) => runId),
		);
		if (!owner) return rows;
		const owners = runs.map((run) =>
			owner === "tedi_id" ? run.tediId : run.organizationId,
		);
		return sql`${anyOf(owner, owners)} AND ${rows}`;
	};

/** Rows the agent wrote while a run that read figures was going on. */
const byAuthor =
	(author: string, organization: string, created: string) =>
	(runs: FigureRun[]) => {
		// Tables store ISO or space-separated times; both start with the day.
		const time = sql`replace(${sql.identifier(created)}, ' ', 'T')`;
		return sql`(${sql.join(
			runs.map(({ organizationId, tediId, since, until }) => {
				const from = isoTime(since).slice(0, 19);
				const to = new Date(utc(until) + AFTER_RUN_MS)
					.toISOString()
					.slice(0, 19);
				return sql`(${sql.identifier(organization)} = ${organizationId}
					AND ${sql.identifier(author)} = ${tediId}
					AND ${sql.identifier(created)} >= ${from.slice(0, 10)}
					AND ${time} >= ${from}
					AND left(${time}, 19) <= ${to})`;
			}),
			sql` OR `,
		)})`;
	};

/** Saved times are UTC, with or without the zone. */
const utc = (time: string) =>
	Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(time) ? time : `${isoTime(time)}Z`);

/**
 * Work runs and events are not here: Work reads take figures out for everyone,
 * and settlement compares the stored rows.
 */
export const DERIVED_TABLES: readonly DerivedTable[] = [
	{
		table: "trace_bundles",
		where: byRun("run_id", "tedi_id"),
		organization: "org_id",
		created: "created_at",
		text: ["summary"],
		json: ["metadata"],
	},
	{
		table: "harness_subject_trace_bundles",
		where: byRun("run_id"),
		organization: "org_id",
		created: "created_at",
		text: ["summary"],
		json: ["metadata"],
	},
	{
		table: "tedi_rationale_records",
		where: byRun("run_id", "tedi_id"),
		organization: "org_id",
		created: "created_at",
		text: ["action", "rationale", "outcome"],
		json: ["evidence"],
	},
	{
		table: "tedi_provisional_outcomes",
		where: byRun("run_id", "tedi_id"),
		organization: "org_id",
		created: "created_at",
		text: ["title"],
		json: ["payload"],
	},
	{
		table: "learning_interaction_events",
		where: byRun("run_id", "tedi_id"),
		organization: "organization_id",
		created: "created_at",
		json: ["metadata"],
	},
	{
		table: "tedi_artifacts",
		where: byRun("run_id", "tedi_id"),
		organization: "organization_id",
		created: "created_at",
		text: ["name"],
		json: ["metadata"],
		pointers: ["uri"],
	},
	{
		table: "kernel_runtime_runs",
		where: byRun("child_run_id", "organization_id"),
		organization: "organization_id",
		created: "created_at",
		text: ["preview", "progress_detail"],
		json: ["metadata"],
	},
	{
		table: "memory_facts",
		where: byAuthor("tedi_id", "organization_id", "created_at"),
		organization: "organization_id",
		created: "created_at",
		text: ["content", "summary"],
		json: ["metadata"],
	},
	{
		table: "work_item_comments",
		where: byAuthor("author_id", "org_id", "created_at"),
		organization: "org_id",
		created: "created_at",
		text: ["body"],
	},
	{
		table: "tedi_approval_requests",
		where: byAuthor("tedi_id", "org_id", "created_at"),
		organization: "org_id",
		created: "created_at",
		text: ["description"],
		json: ["payload"],
	},
	{
		table: "tedi_email_messages",
		where: byAuthor("tedi_id", "organization_id", "created_at"),
		organization: "organization_id",
		created: "created_at",
		text: ["subject", "body_preview", "text_body"],
	},
];

type Clean = <T extends JsonValue>(value: T) => T;

/** Runs that may repeat any figure, and runs that only read a receipt. */
export function cleanupGroups(runs: FigureRun[]): Array<{
	runs: FigureRun[];
	scope: "text" | "receipt";
	withoutFigures: Clean;
}> {
	return [
		{
			runs: runs.filter(({ figures }) => figures),
			scope: "text",
			withoutFigures: (value) =>
				withholdBillingFigures(withoutRoutingFigures(value)),
		},
		{
			runs: runs.filter(({ figures }) => !figures),
			scope: "receipt",
			withoutFigures: withoutRoutingFigures,
		},
	];
}

type TextTable = Omit<DerivedTable, "where"> & {
	/** Rows someone still has to answer: counted, and left as they are. */
	open?: SQL;
};

/** The row without figures, or nothing when it holds none. */
function recordChange(
	{ organization, created, text, json, pointers }: TextTable,
	record: Row,
	withoutFigures: Clean,
): Change[] {
	const set: Change["set"] = {};
	for (const [columns, isJson] of [
		[text, false],
		[json, true],
	] as const)
		for (const column of columns ?? []) {
			const value = record[column] ?? null;
			const next = withoutFigures(value);
			if (next !== value) set[column] = { value: next, json: isJson };
		}
	if (!/^(?:image|audio|video)\//.test(String(record.mime_type ?? "")))
		for (const column of pointers ?? [])
			if (record[column]) set[column] = { value: null, json: false };
	if (!Object.keys(set).length) return [];
	return [
		{
			key: String(record.id),
			original: record,
			createdAt: String(record[created]),
			organizationId: String(record[organization]),
			tediId: (record.tedi_id as string | null) ?? null,
			conversationId: (record.conversation_id as string | null) ?? null,
			runId: (record.run_id as string | null) ?? null,
			set,
		},
	];
}

/** What was written from these runs elsewhere in the core store. */
export async function withholdDerivedRows(
	db: DbQueryClient,
	table: DerivedTable,
	runs: FigureRun[],
	/** How this group's runs are cleaned; see `cleanupGroups`. */
	withoutFigures: Clean,
	options: WithholdOptions,
): Promise<number> {
	if (!runs.length) return 0;
	const rows = (await db.all(
		sql`SELECT to_jsonb(t) AS record FROM ${sql.identifier(table.table)} AS t WHERE ${table.where(runs)}`,
	)) as Array<{ record: Row }>;
	const changes = rows.flatMap(({ record }) =>
		recordChange(table, record, withoutFigures),
	);
	if (!options.countOnly)
		await applyChanges(
			db,
			{ name: "core", db },
			table.table,
			changes,
			options.now,
		);
	return changes.length;
}

const SKILL_RUN_ROWS = 200;
/** Step files that readers parse; only lines with a figure go. */
const SKILL_RUN_INDEXES = /(?:^|\/)(?:timeline|manifest)\.json$/;

const withheldFile = (text: string | null, path: string) => {
	if (text === null || !/\d/.test(text)) return text;
	if (!SKILL_RUN_INDEXES.test(path))
		return JSON.stringify({ withheld: WITHHELD_ANSWER });
	try {
		return JSON.stringify(withholdBillingFigures(JSON.parse(text)));
	} catch {
		return withholdBillingFigures(text);
	}
};

/** One page of finished skill runs whose code used a billing read. */
export async function withholdSkillRuns(
	db: DbQueryClient,
	after: string,
	options: WithholdOptions,
): Promise<{ counts: Record<string, number>; next: string | null }> {
	const rows = (await db.all(
		sql`SELECT t.id, CASE WHEN t.status IN ('completed', 'failed', 'canceled') AND (${sql.join(
			BILLING_FIGURE_TOOLS.map(
				(tool) => sql`strpos(t.workflow_source, ${tool}) > 0`,
			),
			sql` OR `,
		)}) THEN to_jsonb(t) END AS record
			FROM skill_runs AS t WHERE t.id > ${after}
			ORDER BY t.id LIMIT ${SKILL_RUN_ROWS}`,
	)) as Array<{ id: string; record: Row | null }>;
	const runs = rows.flatMap(({ record }) =>
		record && callsBillingRead({ arguments: record.workflow_source })
			? [record]
			: [],
	);
	const counts: Record<string, number> = {};
	const apply = async (
		store: EventStore,
		table: string,
		changes: Change[],
	): Promise<void> => {
		const name = `${store.name}:${table}`;
		counts[name] = (counts[name] ?? 0) + changes.length;
		if (!options.countOnly)
			await applyChanges(db, store, table, changes, options.now);
	};
	const change = (run: Row, record: Row, set: Change["set"]): Change[] => {
		const changed = Object.entries(set).filter(
			([column, { value }]) =>
				JSON.stringify(value) !== JSON.stringify(record[column] ?? null),
		);
		return changed.length
			? [
					{
						key: String(record.id),
						original: record,
						createdAt: String(record.created_at ?? run.started_at),
						organizationId: String(run.organization_id),
						tediId: (run.tedi_id as string | null) ?? null,
						conversationId: null,
						runId: String(run.id),
						set: Object.fromEntries(changed),
					},
				]
			: [];
	};
	const [core] = eventStores(db);
	for (const run of runs) {
		const { result, error } = withoutAnswer({
			result: run.result ?? null,
			error: run.error ?? null,
		});
		await apply(
			core!,
			"skill_runs",
			change(run, run, {
				result: { value: result ?? null, json: true },
				error: { value: error ?? null, json: false },
			}),
		);
		for (const store of eventStores(db)) {
			const files = (await store.db.all(
				sql`SELECT id, run_id, path, mime_type, content_inline, content_r2_key, created_at
					FROM skill_run_artifacts WHERE run_id = ${String(run.id)}`,
			)) as Row[];
			await apply(
				store,
				"skill_run_artifacts",
				files.flatMap((file) => {
					if (/^(?:image|audio|video)\//.test(String(file.mime_type)))
						return [];
					const inline = file.content_inline as string | null;
					return change(run, file, {
						content_inline: {
							value: file.content_r2_key
								? JSON.stringify({ withheld: WITHHELD_ANSWER })
								: withheldFile(inline, String(file.path)),
							json: false,
						},
						// Without its key no reader reaches the stored body.
						content_r2_key: { value: null, json: false },
					});
				}),
			);
		}
	}
	return {
		counts,
		next: rows.length === SKILL_RUN_ROWS ? rows.at(-1)!.id : null,
	};
}

const requestIsOpen = (column: string) =>
	sql`EXISTS (SELECT 1 FROM work_interactions AS i WHERE i.id = t.${sql.identifier(column)} AND i.status = 'open')`;

/** Notes and file excerpts that may quote a read without a run to find them by. */
export const QUOTING_TABLES: readonly TextTable[] = [
	{
		table: "work_item_comments",
		organization: "org_id",
		created: "created_at",
		text: ["body"],
	},
	{
		table: "memory_facts",
		organization: "organization_id",
		created: "created_at",
		text: ["content", "summary"],
	},
	{
		table: "workspace_output_index",
		organization: "organization_id",
		created: "updated_at",
		text: ["search_text", "note"],
	},
	{
		table: "workspace_feed_ledger",
		organization: "organization_id",
		created: "at",
		text: ["summary"],
	},
	{
		table: "work_interactions",
		organization: "org_id",
		created: "created_at",
		text: ["subject", "prompt"],
		json: ["metadata"],
		open: sql`t.status = 'open'`,
	},
	{
		table: "work_interaction_card_revisions",
		organization: "org_id",
		created: "created_at",
		text: ["body", "summary", "instruction"],
		json: ["proposal"],
		open: requestIsOpen("request_id"),
	},
	{
		table: "work_interaction_responses",
		organization: "org_id",
		created: "responded_at",
		text: ["body"],
		json: ["metadata"],
		open: requestIsOpen("interaction_id"),
	},
	{
		table: "decision_exposures",
		organization: "organization_id",
		created: "occurred_at",
		json: ["snapshot", "context"],
	},
	{
		table: "learning_interaction_events",
		organization: "organization_id",
		created: "created_at",
		json: ["metadata"],
	},
	{
		table: "kernel_runtime_runs",
		organization: "organization_id",
		created: "created_at",
		text: ["preview", "progress_detail"],
		json: ["metadata"],
	},
];

/** One page of a table, for lines that name a billing read and its figures. */
export async function withholdQuotedReads(
	db: DbQueryClient,
	table: TextTable,
	after: string,
	options: WithholdOptions,
): Promise<{ matched: number; open: number; next: string | null }> {
	const limit = table.json ? QUOTE_JSON_ROWS : QUOTE_ROWS;
	const body = sql`concat_ws(' ', ${sql.join(
		[...(table.text ?? []), ...(table.json ?? [])].map(
			(column) => sql`t.${sql.identifier(column)}`,
		),
		sql`, `,
	)})`;
	const rows = (await db.all(
		sql`SELECT t.id, CASE WHEN ${sql.join(
			BILLING_FIGURE_TOOLS.map((tool) => sql`strpos(${body}, ${tool}) > 0`),
			sql` OR `,
		)} THEN to_jsonb(t) END AS record, ${table.open ?? sql`false`} AS is_open
			FROM ${sql.identifier(table.table)} AS t
			WHERE t.id > ${after} ORDER BY t.id LIMIT ${limit}`,
	)) as Array<{ id: string; record: Row | null; is_open: boolean }>;
	const quoting = rows.flatMap(({ record, is_open }) =>
		(record ? recordChange(table, record, withoutQuotedReads) : []).map(
			(change) => ({ change, is_open }),
		),
	);
	const changes = quoting.flatMap(({ change, is_open }) =>
		is_open ? [] : [change],
	);
	if (!options.countOnly)
		await applyChanges(
			db,
			{ name: "core", db },
			table.table,
			changes,
			options.now,
		);
	return {
		matched: changes.length,
		open: quoting.length - changes.length,
		next: rows.length === limit ? rows.at(-1)!.id : null,
	};
}

/** Saved file revisions whose body is in object storage, in row order. */
export async function nextFileRevisions(db: DbQueryClient, after: string) {
	return db
		.select({
			id: workspaceOutputIndex.id,
			organizationId: workspaceOutputIndex.organizationId,
			workspaceId: workspaceOutputIndex.workspaceId,
			outputId: workspaceOutputIndex.outputId,
			revisionId: workspaceOutputIndex.revisionId,
			bodyR2Key: workspaceOutputIndex.bodyR2Key,
			contentSha256: workspaceOutputIndex.contentSha256,
			contentBytes: workspaceOutputIndex.contentBytes,
			createdAt: workspaceOutputIndex.revisionCreatedAt,
		})
		.from(workspaceOutputIndex)
		.where(sql`${workspaceOutputIndex.id} > ${after}`)
		.orderBy(asc(workspaceOutputIndex.id))
		.limit(FILE_ROWS);
}

export type FileRevision = Awaited<
	ReturnType<typeof nextFileRevisions>
>[number];

/** Keeps a file revision's original body before its store points elsewhere. */
export async function keepFileRevision(
	db: DbQueryClient,
	file: FileRevision,
	content: string,
	now: Date,
): Promise<void> {
	const source = "files:os_output_revisions";
	await db
		.insert(withheldRecords)
		.values({
			id: `${source}:${file.id}`,
			organizationId: file.organizationId,
			tediId: null,
			conversationId: null,
			runId: null,
			source,
			sourceKey: file.id,
			record: { ...file, content },
			sourceCreatedAt: file.createdAt,
			withheldAt: now.toISOString(),
		})
		.onConflictDoNothing({ target: withheldRecords.id });
}

export async function readdressFileRevision(
	db: DbQueryClient,
	file: FileRevision,
	body: { bodyR2Key: string; contentSha256: string; contentBytes: number },
): Promise<void> {
	await db
		.update(workspaceOutputIndex)
		.set(body)
		.where(
			and(
				eq(workspaceOutputIndex.id, file.id),
				eq(workspaceOutputIndex.organizationId, file.organizationId),
			),
		);
}

/** Home's own record of a handoff to one of these runs, and its reply. */
export async function withholdHomeEvents(
	db: DbQueryClient,
	store: EventStore,
	runs: FigureRun[],
	scope: "text" | "receipt",
	options: WithholdOptions,
): Promise<number> {
	if (!runs.length) return 0;
	const organizations = [...new Set(runs.map((run) => run.organizationId))];
	const homeRuns = await db
		.select({ id: kernelRuntimeRuns.id })
		.from(kernelRuntimeRuns)
		.where(
			and(
				anyIds(kernelRuntimeRuns.organizationId, organizations),
				anyIds(
					kernelRuntimeRuns.childRunId,
					runs.map(({ runId }) => runId),
				),
			),
		);
	if (!homeRuns.length) return 0;
	const table = kernelEvents(store);
	const ids = homeRuns.map(({ id }) => id);
	const rows = await store.db
		.select({
			id: table.id,
			kind: table.kind,
			payload: table.payload,
			delta: table.delta,
			runtimeMetadata: table.runtimeMetadata,
			createdAt: table.createdAt,
			organizationId: table.organizationId,
			conversationId: table.conversationId,
			runId: table.runId,
		})
		.from(table)
		.where(
			and(
				oneOf(store, table.organizationId, organizations),
				oneOf(store, table.runId, ids),
				ne(table.kind, "message.received"),
			),
		);
	const changes = rows.flatMap((row) => {
		const next = eventWithoutFigures(row as EventText, scope);
		return next ? [eventChange(row, next, null)] : [];
	});
	if (!options.countOnly)
		await applyChanges(db, store, KERNEL_EVENTS, changes, options.now);
	return changes.length;
}

/** Original replies of one conversation, for the agent runtime's own copies. */
export async function listWithheldReplies(
	db: DbQueryClient,
	conversation: BillingConversation,
	after: string,
	limit = 40,
) {
	const rows = await db
		.select({
			id: withheldRecords.id,
			text: sql<
				string | null
			>`${withheldRecords.record}->'payload'->>'content'`.as("reply"),
			createdAt: withheldRecords.sourceCreatedAt,
		})
		.from(withheldRecords)
		.where(
			and(
				sql`${withheldRecords.source} LIKE ${`%:${TEDI_EVENTS}`}`,
				eq(withheldRecords.tediId, conversation.tediId),
				eq(withheldRecords.conversationId, conversation.conversationId),
				sql`${withheldRecords.record}->>'kind' = 'message.completed'`,
				sql`${withheldRecords.id} > ${after}`,
			),
		)
		.orderBy(asc(withheldRecords.id))
		.limit(limit);
	return {
		replies: rows.flatMap(({ text, createdAt }) =>
			text ? [{ text, day: createdAt.slice(0, 10) }] : [],
		),
		next: rows.length === limit ? rows.at(-1)!.id : null,
	};
}

/** Rows moved out per source table. Counts only. */
export function countWithheldRecords(db: DbQueryClient) {
	return db
		.select({
			source: withheldRecords.source,
			rows: sql<number>`count(*)::int`.as("withheld_rows"),
			runs: sql<number>`count(DISTINCT ${withheldRecords.runId})::int`.as(
				"withheld_runs",
			),
			agents: sql<number>`count(DISTINCT ${withheldRecords.tediId})::int`.as(
				"withheld_agents",
			),
			organizations:
				sql<number>`count(DISTINCT ${withheldRecords.organizationId})::int`.as(
					"withheld_organizations",
				),
			/** Every day the original rows were created on. */
			days: sql<
				string[]
			>`array_agg(DISTINCT left(${withheldRecords.sourceCreatedAt}, 10))`.as(
				"withheld_days",
			),
		})
		.from(withheldRecords)
		.groupBy(withheldRecords.source)
		.orderBy(withheldRecords.source);
}

/**
 * What the agent runtime moved out of its own copies, from the job's receipts:
 * those originals stay in each agent's own store. `conversation_records` was
 * reported once per page by earlier passes, so it is left out.
 */
export async function countRuntimeRecords(db: DbQueryClient) {
	return (await db.all(sql`SELECT c.key AS source, sum(c.value::int)::int AS rows
		FROM platform_cron_executions AS e, jsonb_each_text(e.affected_row_counts) AS c
		WHERE e.schedule_id = 'billing-figure-withholding' AND c.key LIKE 'agent_runtime:%' AND c.key <> 'agent_runtime:conversation_records'
		GROUP BY c.key ORDER BY c.key`)) as Array<{ source: string; rows: number }>;
}
