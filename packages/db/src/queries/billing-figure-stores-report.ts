/**
 * Counts saved rows that name a billing figure tool, in every table of the
 * core store and in the logs databases (Work 053c8403). A row that names a
 * tool may hold its result, its arguments or only its name; `withFigure`
 * narrows that to rows that also hold a money amount, a share or a credit or
 * token count. Counts only: no id, name or value of a row is returned.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import { getColumns, getTableName, sql, type SQL } from "drizzle-orm";
import type { SQLiteTable } from "drizzle-orm/sqlite-core";
import { withinStatementBudget } from "../core-store/statement-budget";
import { getLogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import { skillRunArtifacts } from "../schema/cognitive";
import { kernelRequestEvents } from "../schema/kernel-requests";
import { archivedAgentSessionEvents } from "../schema/logs-db-archives";
import {
	kernelRuntimeEvents,
	tediRuntimeEvents,
} from "../schema/runtime-event-ledgers";
import { tediEmailEvents } from "../schema/tedi-email";
import { workAttemptSteps } from "../schema/work-attempt-activity";
import { workflowRunLedger } from "../schema/workflow-runs";
import { organizations } from "../schema-pg/tables/access";
import { cmsSites } from "../schema-pg/tables/cms";

export interface BillingFigureStoreRow {
	[key: string]: string | number | null | undefined;
	store: string;
	table: string;
	/** The event kind, for a table that has one. */
	kind?: string | null;
	/** Rows that name a billing figure tool. */
	rows?: number;
	/** Of those, rows that hold code calling one. */
	called?: number;
	/** Of those, rows that also hold something that reads like a figure. */
	withFigure?: number;
	/** Of those, rows that quote the answer of a read. */
	quoting?: number;
	/** Distinct runs of those rows, summed over the counts a table took. */
	runs?: number | null;
	oldestDay?: string | null;
	newestDay?: string | null;
	error?: "read_failed" | "timeout";
	/** Counts that failed this way. */
	counts?: number;
}

/** A saved conversation with a quoted answer in one of its events. */
export interface QuotingChat {
	tediId: string;
	conversationId: string;
}

/** Agent or Home events and skill files that quote an answer, to clean up. */
export interface QuotingEvents {
	table: string;
	ids: string[];
}

export interface BillingFigureStorePage {
	rows: BillingFigureStoreRow[];
	/** Conversations to look up in the agents' own stores as well. */
	chats: QuotingChat[];
	/** Counts that finished, matches or not. */
	read: number;
	nextCursor: string | null;
}

/** Longest one count may run. */
const COUNT_BUDGET_MS = 6_000;
/** Stored bytes one count reads, side-stored values included. */
const CHUNK_BYTES = 12 * 1024 * 1024;

const FIGURE_PATTERN =
	"[0-9] ?%|[$€£] ?[0-9]|[0-9] ?([KMB] ?)?(USD|EUR|credits?|tokens?)|(usd|credits|cents|amount|spend|cost)[a-z_]*[\"']* ?: ?[\"']*-?[0-9]";

/** The tool's name followed by an argument list: a call, not a mention. */
const CALL_PATTERN = `(${BILLING_FIGURE_TOOLS.join("|")})\\s*\\(`;

interface CoreTable {
	schema: string;
	table: string;
	columns: string[];
	/** Heap blocks one count reads, and the table's blocks. */
	chunk: number;
	blocks: number;
}

async function listCoreTables(db: DbQueryClient): Promise<CoreTable[]> {
	const rows = (await db.all(sql`
		SELECT n.nspname AS schema, c.relname AS "table",
			(pg_relation_size(c.oid) / 8192)::int AS blocks,
			pg_table_size(c.oid)::float8 AS bytes,
			(SELECT string_agg(a.attname, ',') FROM pg_attribute AS a
				WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns
		FROM pg_class AS c
		INNER JOIN pg_namespace AS n ON n.oid = c.relnamespace
		WHERE c.relkind = 'r'
			AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
		ORDER BY n.nspname, c.relname`)) as Array<{
		schema: string;
		table: string;
		blocks: number;
		bytes: number;
		columns: string;
	}>;
	return rows.map(({ bytes, ...row }) => {
		const blocks = Math.max(1, row.blocks);
		const chunks = Math.max(1, bytes / CHUNK_BYTES);
		return {
			...row,
			blocks,
			// A power of two, so a table that grows a little keeps its cursors.
			chunk: 2 ** Math.max(0, Math.ceil(Math.log2(blocks / chunks))),
			columns: row.columns.split(","),
		};
	});
}

const coreTableName = ({
	schema,
	table,
}: Pick<CoreTable, "schema" | "table">) =>
	schema === "public" ? table : `${schema}.${table}`;

function corePatterns(): SQL {
	return sql.join(
		BILLING_FIGURE_TOOLS.map((tool) => sql`${`%${tool}%`}`),
		sql`, `,
	);
}

const EVENT_TABLES = new Set<string>([
	getTableName(tediRuntimeEvents),
	getTableName(kernelRuntimeEvents),
	getTableName(skillRunArtifacts),
]);

/** These rows by id, when the table holds events. */
const eventsOf = (table: string, rows: readonly JsonValue[]): QuotingEvents[] =>
	rows.length && EVENT_TABLES.has(table)
		? [{ table, ids: rows.map((row) => String((row as { id: string }).id)) }]
		: [];

/** The conversations of these events. */
function chatsOf(events: readonly JsonValue[]): QuotingChat[] {
	return events.flatMap((event) => {
		const { tedi_id, conversation_id } = event as Record<string, JsonValue>;
		return typeof tedi_id === "string" && typeof conversation_id === "string"
			? [{ tediId: tedi_id, conversationId: conversation_id }]
			: [];
	});
}

async function countCoreTable(
	db: DbQueryClient,
	{ schema, table, columns }: CoreTable,
	budgetMs: number,
	fromBlock: number,
	toBlock: number | null,
): Promise<Counted> {
	const kind = columns.includes("kind") ? sql`t.kind::text` : sql`NULL::text`;
	const run = columns.includes("run_id") ? sql`t.run_id` : sql`NULL::text`;
	const created = columns.includes("created_at")
		? sql`left(t.created_at::text, 10)`
		: sql`NULL::text`;
	const matches = await withinStatementBudget(
		db,
		db
			.select({
				kind: sql<string | null>`m.kind`,
				rows: sql<number>`count(*)::int`.as("matched"),
				called:
					sql<number>`(count(*) FILTER (WHERE m.body ~ ${CALL_PATTERN}))::int`.as(
						"called",
					),
				withFigure:
					sql<number>`(count(*) FILTER (WHERE m.body ~* ${FIGURE_PATTERN}))::int`.as(
						"with_figure",
					),
				// Judged here and dropped: no text of a row leaves this function.
				figures: sql<
					JsonValue[]
				>`coalesce(jsonb_agg(m.record) FILTER (WHERE m.body ~* ${FIGURE_PATTERN}), '[]'::jsonb)`.as(
					"figures",
				),
				runs: sql<number>`count(DISTINCT m.run)::int`.as("runs"),
				oldestDay: sql<string | null>`min(m.day)`.as("oldest_day"),
				newestDay: sql<string | null>`max(m.day)`.as("newest_day"),
			})
			.from(
				sql`(SELECT s.body, to_jsonb(t) AS record, ${kind} AS kind, ${run} AS run, ${created} AS day
					FROM ${sql.identifier(schema)}.${sql.identifier(table)} AS t
					CROSS JOIN LATERAL (SELECT t::text AS body OFFSET 0) AS s
					WHERE t.ctid >= ${`(${fromBlock},0)`}::tid
						${toBlock === null ? sql`` : sql`AND t.ctid < ${`(${toBlock},0)`}::tid`}
						AND s.body LIKE ANY (ARRAY[${corePatterns()}])) AS m`,
			)
			.groupBy(sql`m.kind`),
		budgetMs,
		{ serial: true, noJit: true },
	);
	const name = coreTableName({ schema, table });
	const chats: QuotingChat[] = [];
	const events: QuotingEvents[] = [];
	const rows = matches.map(({ figures, ...row }) => {
		const quoting = figures.filter(
			(record) => withoutQuotedAnswers(record) !== record,
		);
		if (table === "tedi_runtime_events") chats.push(...chatsOf(quoting));
		events.push(...eventsOf(name, quoting));
		return {
			store: "core",
			table: name,
			...row,
			quoting: quoting.length,
			runs: columns.includes("run_id") ? row.runs : null,
		};
	});
	return { rows, chats, events };
}

const LOG_TABLES: readonly SQLiteTable[] = [
	kernelRuntimeEvents,
	skillRunArtifacts,
	workflowRunLedger,
	kernelRequestEvents,
	workAttemptSteps,
	archivedAgentSessionEvents,
	tediEmailEvents,
	tediRuntimeEvents,
];

/** Rows one read of a log table covers at first, at least and at most. */
const LOG_ROWS = { first: 2_000, least: 1, most: 8_000 };
/** A read in this range is a good size: a longer one keeps others waiting. */
const READ_MS = { short: 400, long: 1_200 };
/** After a read the database gets as long for its other readers, up to this. */
const REST_MS = 1_000;

/** The next rows of a log table in stored order, and which of them name a read. */
async function namedLogRows(
	db: DbQueryClient,
	table: SQLiteTable,
	after: number,
	size: number,
): Promise<{ last: number; read: number; named: number[] } | null> {
	const body = sql.join(
		Object.values(getColumns(table)).map(
			(column) => sql`coalesce(${column}, '')`,
		),
		sql` || ' ' || `,
	);
	const names = sql.join(
		BILLING_FIGURE_TOOLS.map((tool) => sql`instr(p.body, ${tool}) > 0`),
		sql` OR `,
	);
	const [page] = (await db.all(sql`SELECT max(p.at) AS last, count(*) AS read,
			json_group_array(p.at) FILTER (WHERE ${names}) AS named
		FROM (SELECT rowid AS at, ${body} AS body FROM ${table}
			WHERE rowid > ${after} ORDER BY rowid LIMIT ${size}) AS p`)) as Array<{
		last: number | null;
		read: number;
		named: string;
	}>;
	return page?.last == null
		? null
		: {
				last: page.last,
				read: page.read,
				named: JSON.parse(page.named) as number[],
			};
}

/** Rows judged at a time; each may hold a large result. */
const JUDGED_ROWS = 10;

/** These rows, without the ones that quote no answer. */
async function quotingLogRows(
	db: DbQueryClient,
	table: SQLiteTable,
	named: readonly number[],
): Promise<JsonValue[]> {
	const records = (await db.all(
		sql`SELECT * FROM ${table} WHERE rowid IN (SELECT value FROM json_each(${JSON.stringify(named)}))`,
	)) as JsonValue[];
	return records.filter((record) => {
		const saved = Object.fromEntries(
			Object.entries(record as Record<string, JsonValue>).map(
				([name, value]) => [name, parsedText(value)],
			),
		);
		return withoutQuotedAnswers(saved) !== saved;
	});
}

/** JSON kept as text says which part names the read. */
function parsedText(value: JsonValue): JsonValue {
	if (typeof value !== "string" || !/^\s*[[{]/.test(value)) return value;
	try {
		return JSON.parse(value) as JsonValue;
	} catch {
		return value;
	}
}

/** Every organization, to open its Home by name. */
export async function listOrganizationIds(db: DbQueryClient) {
	const rows = await db.select({ id: organizations.id }).from(organizations);
	return rows.map(({ id }) => id);
}

/** Every site, in an order a later page can go on in. */
export async function listSiteSlugs(db: DbQueryClient) {
	const rows = await db
		.select({ slug: cmsSites.slug })
		.from(cmsSites)
		.orderBy(cmsSites.slug);
	return rows.map(({ slug }) => slug);
}

/** Codes of a statement that was cut off or refused for its size. */
const TOO_LARGE = new Set(["57014", "54000", "53200"]);

/** The Postgres code, however deep the drivers wrapped it. */
function errorCode(error: unknown): string | undefined {
	for (let at = error, depth = 0; at && depth < 6; depth++) {
		const { code, cause } = at as { code?: unknown; cause?: unknown };
		if (typeof code === "string") return code;
		at = cause;
	}
	return undefined;
}

interface Counted {
	rows: BillingFigureStoreRow[];
	chats: QuotingChat[];
	events: QuotingEvents[];
}

function nextSize(size: number, tookMs: number, maximum: number) {
	if (tookMs > READ_MS.long) return Math.ceil(size / 2);
	return tookMs < READ_MS.short ? Math.min(size * 2, maximum) : size;
}

function rest(tookMs: number) {
	return new Promise<void>((done) =>
		setTimeout(done, Math.min(tookMs, REST_MS)),
	);
}

interface Step {
	key: string;
	table: CoreTable;
	from: number;
	to: number;
}

async function steps(db: DbQueryClient): Promise<Step[]> {
	const list: Step[] = [];
	for (const table of await listCoreTables(db))
		for (let from = 0; from < table.blocks; from += table.chunk)
			list.push({
				key: `core:${table.schema}.${table.table}:${from}`,
				table,
				from,
				to: Math.min(from + table.chunk, table.blocks),
			});
	return list;
}

/** D1 has no statement timeout; a slow count is reported and left behind. */
function withinTime<T>(work: Promise<T>, budgetMs: number): Promise<T> {
	return Promise.race([
		work,
		new Promise<never>((_, reject) =>
			setTimeout(
				() =>
					reject(new Error("Count timed out", { cause: { code: "57014" } })),
				budgetMs,
			),
		),
	]);
}

/** One row per store, table and kind, whatever number of counts it took. */
function merged(rows: readonly BillingFigureStoreRow[]) {
	const groups = new Map<string, BillingFigureStoreRow>();
	for (const row of rows) {
		const key = [row.store, row.table, row.kind, row.error].join("|");
		const group = groups.get(key);
		if (!group) {
			groups.set(key, { ...row, ...(row.error ? { counts: 1 } : {}) });
			continue;
		}
		if (row.error) group.counts = Number(group.counts) + 1;
		for (const name of [
			"rows",
			"called",
			"withFigure",
			"quoting",
			"runs",
		] as const)
			if (typeof row[name] === "number")
				group[name] = (group[name] ?? 0) + row[name];
		if (row.oldestDay && row.oldestDay < (group.oldestDay ?? "~"))
			group.oldestDay = row.oldestDay;
		if (row.newestDay && row.newestDay > (group.newestDay ?? ""))
			group.newestDay = row.newestDay;
	}
	return [...groups.values()];
}

/** A lost connection says nothing about a table: the page is asked for again. */
const isLostConnection = (code: string | undefined) =>
	code === undefined || /^(?:08|57P)/.test(code);

/**
 * Reads core tables from `cursor` on until the deadline; a table that cannot be
 * read is reported as such, never as empty.
 */
export async function readBillingFigureStores(
	db: DbQueryClient,
	input: { deadline: number; cursor?: string },
): Promise<BillingFigureStorePage & { events: QuotingEvents[] }> {
	const all = await steps(db);
	// `<step>` or, inside a block range, `<step>+<block>+<blocks per piece>`.
	const [key, block, size] = (input.cursor ?? all[0]?.key ?? "").split("+");
	const start = all.findIndex((step) => step.key === key);
	if (start < 0) throw new Error("Unknown billing figure report cursor");
	const rows: BillingFigureStoreRow[] = [];
	const chats: QuotingChat[] = [];
	const events: QuotingEvents[] = [];
	let read = 0;
	let at = Number(block ?? all[start]!.from);
	let width = Number(size ?? 0);
	// Finish ranges in order so the cursor covers every read we keep. Start
	// small on each table and carry the learned width across ranges and pages.
	for (let index = start; index < all.length; index++) {
		const step = all[index]!;
		const { table, to } = step;
		if (!width) width = Math.ceil(table.chunk / 8);
		const name = coreTableName(table);
		let failed = false;
		while (at < to) {
			if (input.deadline - Date.now() <= COUNT_BUDGET_MS)
				return {
					rows: merged(rows),
					chats,
					events,
					read,
					nextCursor: `${step.key}+${at}+${width}`,
				};
			const end = Math.min(at + width, to);
			const blocks = end - at;
			const started = Date.now();
			try {
				const counted = await countCoreTable(
					db,
					table,
					blocks > 1 ? COUNT_BUDGET_MS / 2 : COUNT_BUDGET_MS,
					at,
					end < table.blocks ? end : null,
				);
				if (counted.rows.length) rows.push(...counted.rows);
				else rows.push({ store: "core", table: name, rows: 0 });
				chats.push(...counted.chats);
				events.push(...counted.events);
				const took = Date.now() - started;
				// A short tail is not evidence that a full read could grow.
				if (blocks === width || took > READ_MS.long)
					width = nextSize(blocks, took, table.chunk);
			} catch (error) {
				const code = errorCode(error);
				if (isLostConnection(code)) throw error;
				const oversized = TOO_LARGE.has(code ?? "");
				if (oversized && blocks > 1) {
					width = Math.ceil(blocks / 2);
					continue;
				}
				console.warn("[production-report] billing figure count failed", {
					store: "core",
					table: name,
					code,
				});
				rows.push({
					store: "core",
					table: name,
					error: oversized ? "timeout" : "read_failed",
				});
				failed = true;
				if (!oversized) break;
			} finally {
				await rest(Date.now() - started);
			}
			at = end;
		}
		if (!failed) read++;
		at = to;
		if (all[index + 1]?.table !== table) {
			width = 0;
			at = 0;
		}
	}
	return { rows: merged(rows), chats, events, read, nextCursor: null };
}

/** Log databases there are, by binding. */
export const listLogStoreNames = (db: DbQueryClient): string[] =>
	(getLogStores(db)?.partitions ?? []).map(({ binding }) => binding);

/**
 * Reads one log database in stored order, from `cursor` on until the deadline.
 * One read at a time, of a size it answers fast: it refuses every reader once
 * ten seconds of work pile up. The cursor is `<table>|<row>|<rows per read>`,
 * and passes a row only once `clean` has dealt with it.
 */
export async function readBillingFigureLogs(
	db: DbQueryClient,
	binding: string,
	input: { deadline: number; cursor?: string },
	clean: (events: QuotingEvents) => Promise<void>,
): Promise<BillingFigureStorePage & { busy?: true }> {
	const partition = getLogStores(db)?.partitions.find(
		(entry) => entry.binding === binding,
	)?.db;
	if (!partition) throw new Error("Unknown log database");
	const [name, after, rows] = (input.cursor ?? "").split("|");
	let at = name
		? LOG_TABLES.findIndex((table) => getTableName(table) === name)
		: 0;
	if (at < 0) throw new Error("Unknown billing figure report cursor");
	let from = Number(after ?? 0);
	let size = Number(rows ?? LOG_ROWS.first);
	// SQLite treats a negative LIMIT as unlimited and zero as an empty table.
	if (
		!Number.isSafeInteger(size) ||
		size < LOG_ROWS.least ||
		!Number.isSafeInteger(from) ||
		from < 0
	)
		throw new Error("Invalid billing figure report cursor");
	const chats: QuotingChat[] = [];
	const totals = new Map<string, BillingFigureStoreRow>();
	let read = 0;
	const page = (nextCursor: string | null) => ({
		rows: [...totals.values()],
		chats,
		read,
		nextCursor,
	});
	const here = () => `${getTableName(LOG_TABLES[at]!)}|${from}|${size}`;
	while (at < LOG_TABLES.length) {
		if (input.deadline - Date.now() < COUNT_BUDGET_MS) return page(here());
		const table = LOG_TABLES[at]!;
		// Large kernel payloads took about 20s per 75k rows. A fast stretch
		// of small events must not grow the next read to 32k large events.
		size = Math.min(
			size,
			table === kernelRuntimeEvents ? LOG_ROWS.first : LOG_ROWS.most,
		);
		const tableName = getTableName(table);
		const total = totals.get(tableName) ?? {
			store: binding,
			table: tableName,
			rows: 0,
			quoting: 0,
		};
		totals.set(tableName, total);
		const startedAt = Date.now();
		try {
			const found = await withinTime(
				namedLogRows(partition, table, from, size),
				COUNT_BUDGET_MS,
			);
			const tookMs = Date.now() - startedAt;
			read++;
			if (!found) {
				at++;
				from = 0;
				continue;
			}
			for (let next = 0; next < found.named.length; next += JUDGED_ROWS) {
				const named = found.named.slice(next, next + JUDGED_ROWS);
				const quoting = await quotingLogRows(partition, table, named);
				for (const found of eventsOf(tableName, quoting)) await clean(found);
				total.rows = Number(total.rows) + named.length;
				total.quoting = Number(total.quoting) + quoting.length;
				if (table === tediRuntimeEvents) chats.push(...chatsOf(quoting));
				from = named.at(-1)!;
				if (input.deadline < Date.now()) return page(here());
			}
			from = found.last;
			size = nextSize(size, tookMs, LOG_ROWS.most);
			await rest(tookMs);
		} catch (error) {
			const reason = String(
				((error as Error).cause as Error | undefined)?.message ??
					(error as Error).message,
			).slice(0, 200);
			console.warn("[production-report] billing figure count failed", {
				store: binding,
				table: tableName,
				code: errorCode(error),
				reason,
				rows: size,
			});
			// An overloaded database says nothing about the row it was asked for.
			if (size > LOG_ROWS.least || reason.includes("overloaded")) {
				size = Math.max(Math.ceil(size / 4), LOG_ROWS.least);
				return { ...page(here()), busy: true };
			}
			// One row that cannot be read on its own is reported and passed.
			const [row] = (await partition.all(
				sql`SELECT min(rowid) AS next FROM ${table} WHERE rowid > ${from}`,
			)) as Array<{ next: number | null }>;
			total.counts = Number(total.counts ?? 0) + 1;
			from = row?.next ?? from + 1;
		}
	}
	return page(null);
}
