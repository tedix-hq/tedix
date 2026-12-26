/**
 * Counts saved rows that name a billing figure tool, in every table of the
 * core store and in the logs databases (Work 053c8403). A row that names a
 * tool may hold its result, its arguments or only its name; `withFigure`
 * narrows that to rows that also hold a money amount, a share or a credit or
 * token count. Counts only: no id, name or value of a row is returned.
 */
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
import { withoutQuotedReads } from "@tedix/api-contract/utils/withheld-billing";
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
import { readLogPartition } from "./log-partitions";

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
	/** Of those, rows where one line names a read and quotes its figure. */
	quoting?: number;
	/** Distinct runs of those rows, summed over the counts a table took. */
	runs?: number | null;
	oldestDay?: string | null;
	newestDay?: string | null;
	error?: "read_failed" | "timeout";
	/** Counts that failed this way. */
	counts?: number;
}

export interface BillingFigureStorePage {
	rows: BillingFigureStoreRow[];
	/** Counts that finished, matches or not. */
	read: number;
	nextCursor: string | null;
}

/** Longest one count may run. */
const COUNT_BUDGET_MS = 6_000;
/** Stored bytes one count reads, side-stored values included. */
const CHUNK_BYTES = 12 * 1024 * 1024;
const DAY_MS = 86_400_000;

const FIGURE_PATTERN =
	"[0-9] ?%|[$€£] ?[0-9]|[0-9] ?([KMB] ?)?(USD|EUR|credits?|tokens?)|(usd|credits|cents|amount|spend|cost)[a-z_]*[\"']* ?: ?[\"']*-?[0-9]";

/** The tool's name followed by an argument list: a call, not a mention. */
const CALL_PATTERN = `(${BILLING_FIGURE_TOOLS.join("|")})\\s*\\(`;

const day = (value: number) => new Date(value).toISOString().slice(0, 10);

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

function corePatterns(): SQL {
	return sql.join(
		BILLING_FIGURE_TOOLS.map((tool) => sql`${`%${tool}%`}`),
		sql`, `,
	);
}

async function countCoreTable(
	db: DbQueryClient,
	{ schema, table, columns }: CoreTable,
	budgetMs: number,
	fromBlock: number,
	toBlock: number | null,
): Promise<BillingFigureStoreRow[]> {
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
	);
	const name = schema === "public" ? table : `${schema}.${table}`;
	return matches.map(({ figures, ...row }) => ({
		store: "core",
		table: name,
		...row,
		quoting: figures.filter((record) => withoutQuotedReads(record) !== record)
			.length,
		runs: columns.includes("run_id") ? row.runs : null,
	}));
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

async function countLogTable(
	db: DbQueryClient,
	binding: string,
	table: SQLiteTable,
	range?: { from: string; to: string },
): Promise<BillingFigureStoreRow[]> {
	const columns = Object.values(getColumns(table));
	// The largest table is read by its payload alone, which holds every result.
	const body = sql.join(
		(table === tediRuntimeEvents ? [tediRuntimeEvents.payload] : columns).map(
			(column) => sql`coalesce(${column}, '')`,
		),
		sql` || ' ' || `,
	);
	const has = (name: string) => columns.some((column) => column.name === name);
	const created = has("created_at")
		? sql`substr(created_at, 1, 10)`
		: sql`NULL`;
	const rows = await db
		.select({
			kind: (has("kind") ? sql`kind` : sql`NULL`)
				.mapWith(String)
				.as("event_kind"),
			rows: sql<number>`count(*)`.as("matched"),
			runs: (has("run_id") ? sql<number>`count(DISTINCT run_id)` : sql`NULL`)
				.mapWith(Number)
				.as("runs"),
			oldestDay: sql<string | null>`min(${created})`.as("oldest_day"),
			newestDay: sql<string | null>`max(${created})`.as("newest_day"),
		})
		.from(table)
		.where(
			sql`${
				range
					? sql`kind IN ('tool.started', 'tool.completed', 'context.compacted', 'message.completed') AND created_at >= ${range.from} AND created_at < ${range.to} AND`
					: sql``
			} (${sql.join(
				BILLING_FIGURE_TOOLS.map((tool) => sql`instr(${body}, ${tool}) > 0`),
				sql` OR `,
			)})`,
		)
		.groupBy(sql`event_kind`);
	return rows.map((row) => ({
		...row,
		store: binding,
		table: getTableName(table),
		kind: has("kind") ? row.kind : null,
		runs: has("run_id") ? row.runs : null,
	}));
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

/** Halves a range that is too large to read at once, down to one block. */
async function countBlocks(
	db: DbQueryClient,
	table: CoreTable,
	deadline: number,
	from: number,
	to: number | null,
): Promise<BillingFigureStoreRow[]> {
	const blocks = (to ?? table.blocks) - from;
	const left = deadline - Date.now();
	if (left < 250)
		throw new Error("Count timed out", { cause: { code: "57014" } });
	try {
		// Half the time, so that the two halves still have some.
		return await countCoreTable(
			db,
			table,
			blocks > 1 ? left / 2 : left,
			from,
			to,
		);
	} catch (error) {
		if (blocks <= 1 || !TOO_LARGE.has(errorCode(error) ?? "")) throw error;
		const middle = from + Math.ceil(blocks / 2);
		return [
			...(await countBlocks(db, table, deadline, from, middle)),
			...(await countBlocks(db, table, deadline, middle, to)),
		];
	}
}

interface Step {
	key: string;
	store: string;
	table: string;
	run: (budgetMs: number) => Promise<BillingFigureStoreRow[]>;
}

function days(from: number, to: number) {
	const slices: { from: string; to: string }[] = [];
	for (let at = from; at <= to; at += DAY_MS)
		slices.push({ from: day(at), to: day(at + DAY_MS) });
	return slices;
}

async function steps(db: DbQueryClient, now: Date): Promise<Step[]> {
	const list: Step[] = [];
	const today = Date.parse(day(now.getTime()));
	for (const entry of await listCoreTables(db))
		for (let from = 0; from < entry.blocks; from += entry.chunk) {
			const to = from + entry.chunk;
			list.push({
				key: `core:${entry.schema}.${entry.table}:${from}`,
				store: "core",
				table:
					entry.schema === "public"
						? entry.table
						: `${entry.schema}.${entry.table}`,
				run: (budgetMs) =>
					countBlocks(
						db,
						entry,
						Date.now() + budgetMs,
						from,
						to < entry.blocks ? to : null,
					),
			});
		}
	for (const { binding, db: partition } of getLogStores(db)?.partitions ?? []) {
		const row = await readLogPartition(partition);
		// The first partition's directory row starts at the epoch, before any event.
		const [first] = await partition
			.select({ day: sql<string | null>`min(created_at)`.as("first_day") })
			.from(tediRuntimeEvents);
		const from = Date.parse((first?.day ?? day(today)).slice(0, 10));
		const to = Date.parse((row?.toTs ?? day(today)).slice(0, 10));
		for (const table of LOG_TABLES) {
			const ranges = table === tediRuntimeEvents ? days(from, to) : [undefined];
			for (const range of ranges)
				list.push({
					key: `${binding}:${getTableName(table)}:${range?.from ?? ""}`,
					store: binding,
					table: getTableName(table),
					run: (budgetMs) =>
						withinTime(
							countLogTable(partition, binding, table, range),
							budgetMs,
						),
				});
		}
	}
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

const CONCURRENCY = 3;

/**
 * Reads tables from `cursor` on until the deadline; a table that cannot be
 * read is reported as such, never as empty.
 */
export async function readBillingFigureStores(
	db: DbQueryClient,
	input: { deadline: number; now: Date; cursor?: string },
): Promise<BillingFigureStorePage> {
	const all = await steps(db, input.now);
	const start = input.cursor
		? all.findIndex(({ key }) => key === input.cursor)
		: 0;
	if (start < 0) throw new Error("Unknown billing figure report cursor");
	const rows: BillingFigureStoreRow[] = [];
	let read = 0;
	let at = start;
	while (at < all.length && input.deadline - Date.now() > COUNT_BUDGET_MS) {
		const batch = all.slice(at, at + CONCURRENCY);
		const results = await Promise.all(
			batch.map(async ({ store, table, run }) => {
				try {
					const matched = await run(COUNT_BUDGET_MS);
					read++;
					return matched.length ? matched : [{ store, table, rows: 0 }];
				} catch (error) {
					const code = errorCode(error);
					console.warn("[production-report] billing figure count failed", {
						store,
						table,
						code,
					});
					return [
						{
							store,
							table,
							error:
								code === "57014"
									? ("timeout" as const)
									: ("read_failed" as const),
						},
					];
				}
			}),
		);
		rows.push(...results.flat());
		at += batch.length;
	}
	return { rows: merged(rows), read, nextCursor: all[at]?.key ?? null };
}
