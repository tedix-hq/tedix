import { sql, type SQL } from "drizzle-orm";
import { withinStatementBudget } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";
import type { UnusedTableCountReportRow } from "./production-reports";

interface CountedTable {
	schema?: string;
	table: string;
	/** Counts only the matching rows of a table that stays. */
	filter?: { label: string; where: SQL };
}

const TABLES: CountedTable[] = [
	{ table: "token_exchange_grants" },
	{ table: "learning_interaction_org_summaries" },
	{ table: "release_locks" },
	{ table: "tedi_plugins" },
	{ table: "tedi_plugin_installs" },
	{ table: "tedi_plugin_events" },
	{ table: "cutover_changes" },
	{ table: "tedi_tasks" },
	{ table: "work_approval_executions" },
	{ table: "work_case_dependencies" },
	{ table: "work_item_projections" },
	{ schema: "kernel_archive_pilot", table: "kernel_runtime_events" },
	{
		table: "platform_cron_checkpoints",
		filter: {
			label: "schedule_id LIKE 'work-dispatch-shadow%'",
			where: sql`schedule_id LIKE 'work-dispatch-shadow%'`,
		},
	},
	{
		table: "platform_cron_executions",
		filter: {
			label: "schedule_id = 'work-dispatch-shadow'",
			where: sql`schedule_id = 'work-dispatch-shadow'`,
		},
	},
];

/** Longest one count may run, whatever is left of the report's time. */
const COUNT_BUDGET_MS = 8_000;

/**
 * Exact row counts of tables no code reads or writes, taken before their drop
 * migration is written, and of the rows a removed schedule left in two tables
 * that stay. Several of the tables are no longer in the schema, so each is
 * named here and counted only when `to_regclass` finds it. Counts only.
 */
export async function readUnusedTableCountsReport(
	db: DbQueryClient,
	input: { deadline: number },
): Promise<{ rows: UnusedTableCountReportRow[]; complete: boolean }> {
	const rows: UnusedTableCountReportRow[] = [];
	for (const { schema, table, filter } of TABLES) {
		const name = schema ? `${schema}.${table}` : table;
		const base = { table: name, filter: filter?.label ?? null };
		const budgetMs = Math.min(COUNT_BUDGET_MS, input.deadline - Date.now());
		if (budgetMs <= 0) {
			rows.push({ ...base, exists: null, rows: null, error: "deadline" });
			continue;
		}
		try {
			const [found] = (await db.all(
				sql`SELECT to_regclass(${name}::text) IS NOT NULL AS table_exists`,
			)) as Array<{ table_exists: boolean }>;
			if (!found?.table_exists) {
				rows.push({ ...base, exists: false, rows: null });
				continue;
			}
			const relation = schema
				? sql`${sql.identifier(schema)}.${sql.identifier(table)}`
				: sql`${sql.identifier(table)}`;
			const [counted] = await withinStatementBudget(
				db,
				db
					.select({ total: sql<number>`count(*)::int` })
					.from(relation)
					.where(filter?.where),
				budgetMs,
			);
			rows.push({ ...base, exists: true, rows: counted?.total ?? null });
		} catch (error) {
			console.warn("[production-report] unused table count failed", {
				table: name,
				error: String((error as { cause?: unknown })?.cause ?? error),
			});
			rows.push({ ...base, exists: null, rows: null, error: "read_failed" });
		}
	}
	return { rows, complete: rows.every((row) => !row.error) };
}
