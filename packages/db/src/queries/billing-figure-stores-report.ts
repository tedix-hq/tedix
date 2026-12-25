/**
 * Counts saved rows that name a billing figure tool, in every table of the
 * core store and in the logs databases (Work 053c8403). A row that names a
 * tool may hold its result, its arguments or only its name; `withFigure`
 * narrows that to rows that also hold a money amount, a share or a credit or
 * token count. Counts only: no id, name or value of a row is returned.
 */
import { BILLING_FIGURE_TOOLS } from "@tedix/api-contract/utils/billing-figure-tools";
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
	/** Of those, rows that also hold something that reads like a figure. */
	withFigure?: number;
	/** Distinct runs of those rows, for a table that records one. */
	runs?: number | null;
	oldestDay?: string | null;
	newestDay?: string | null;
	error?: "read_failed" | "timeout";
}

export interface BillingFigureStorePage {
	rows: BillingFigureStoreRow[];
	/** Tables or day slices read to the end, matches or not. */
	read: number;
	nextCursor: string | null;
}

/** Longest one count may run. */
const COUNT_BUDGET_MS = 6_000;
/** Rows above which an event table is read one day at a time. */
const DAILY_TABLE = "tedi_runtime_events";
const DAILY_WINDOW_DAYS = 45;
const DAY_MS = 86_400_000;

const FIGURE_PATTERN =
	"[0-9] ?%|[$€£] ?[0-9]|[0-9] ?([KMB] ?)?(USD|EUR|credits?|tokens?)|(usd|credits|cents|amount|spend|cost)[a-z_]*[\"']* ?: ?[\"']*-?[0-9]";

const day = (value: number) => new Date(value).toISOString().slice(0, 10);

interface CoreTable {
	schema: string;
	table: string;
	columns: string[];
}

async function listCoreTables(db: DbQueryClient): Promise<CoreTable[]> {
	const rows = (await db.all(sql`
		SELECT n.nspname AS schema, c.relname AS "table",
			string_agg(a.attname, ',') AS columns
		FROM pg_class AS c
		INNER JOIN pg_namespace AS n ON n.oid = c.relnamespace
		INNER JOIN pg_attribute AS a ON a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped
		WHERE c.relkind IN ('r', 'p') AND NOT c.relispartition
			AND n.nspname NOT LIKE 'pg\\_%' AND n.nspname <> 'information_schema'
		GROUP BY n.nspname, c.relname
		ORDER BY n.nspname, c.relname`)) as Array<{
		schema: string;
		table: string;
		columns: string;
	}>;
	return rows.map((row) => ({ ...row, columns: row.columns.split(",") }));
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
	range?: { from: string; to: string },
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
				withFigure:
					sql<number>`(count(*) FILTER (WHERE m.body ~* ${FIGURE_PATTERN}))::int`.as(
						"with_figure",
					),
				runs: sql<number>`count(DISTINCT m.run)::int`.as("runs"),
				oldestDay: sql<string | null>`min(m.day)`.as("oldest_day"),
				newestDay: sql<string | null>`max(m.day)`.as("newest_day"),
			})
			.from(
				sql`(SELECT s.body, ${kind} AS kind, ${run} AS run, ${created} AS day
					FROM ${sql.identifier(schema)}.${sql.identifier(table)} AS t
					CROSS JOIN LATERAL (SELECT t::text AS body OFFSET 0) AS s
					WHERE ${range ? sql`t.created_at >= ${range.from} AND t.created_at < ${range.to} AND` : sql``}
						s.body LIKE ANY (ARRAY[${corePatterns()}])) AS m`,
			)
			.groupBy(sql`m.kind`),
		budgetMs,
	);
	const name = schema === "public" ? table : `${schema}.${table}`;
	return matches.map((row) => ({
		store: "core",
		table: name,
		...row,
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
	for (const entry of await listCoreTables(db)) {
		const daily = entry.schema === "public" && entry.table === DAILY_TABLE;
		const ranges = daily
			? days(today - DAILY_WINDOW_DAYS * DAY_MS, today)
			: [undefined];
		for (const range of ranges)
			list.push({
				key: `core:${entry.schema}.${entry.table}:${range?.from ?? ""}`,
				store: "core",
				table: entry.table,
				run: (budgetMs) => countCoreTable(db, entry, budgetMs, range),
			});
	}
	for (const { binding, db: partition } of getLogStores(db)?.partitions ?? []) {
		const row = await readLogPartition(partition);
		const from = Date.parse((row?.fromTs ?? day(today)).slice(0, 10));
		const to = Date.parse((row?.toTs ?? day(today)).slice(0, 10));
		for (const table of LOG_TABLES) {
			const ranges = table === tediRuntimeEvents ? days(from, to) : [undefined];
			for (const range of ranges)
				list.push({
					key: `${binding}:${getTableName(table)}:${range?.from ?? ""}`,
					store: binding,
					table: getTableName(table),
					run: () => countLogTable(partition, binding, table, range),
				});
		}
	}
	return list;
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
					return matched;
				} catch (error) {
					const cause = (error as { cause?: { code?: string } })?.cause;
					console.warn("[production-report] billing figure count failed", {
						store,
						table,
						error: String(cause ?? error),
					});
					return [
						{
							store,
							table,
							error:
								cause?.code === "57014"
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
	return { rows, read, nextCursor: all[at]?.key ?? null };
}
