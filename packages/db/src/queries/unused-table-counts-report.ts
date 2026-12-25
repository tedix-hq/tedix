import { sql, type SQL } from "drizzle-orm";
import { withinStatementBudget } from "../core-store/statement-budget";
import type { DbQueryClient } from "../query-client";
import type { UnusedTableCountReportRow } from "./production-reports";

interface CountedRows {
	table: string;
	/** Counts only the matching rows; without it, the whole table. */
	filter?: { label: string; where: SQL };
}

const COUNTS: CountedRows[] = [
	{ table: "tenant_tool_policy_mount_revisions" },
	{
		table: "tenant_tool_policy_mount_revisions",
		filter: {
			label: "retired_unknown_sequence IS NOT NULL",
			where: sql`retired_unknown_sequence IS NOT NULL`,
		},
	},
	{ table: "tenant_tool_policies" },
	// predicate and effect have no default: each write copies the first rule of
	// policy_set into them, so the rows that matter are those that differ from it.
	{
		table: "tenant_tool_policies",
		filter: {
			label: "predicate differs from the first rule in policy_set",
			where: sql`predicate IS DISTINCT FROM policy_set #> '{rules,0,predicate}'`,
		},
	},
	{
		table: "tenant_tool_policies",
		filter: {
			label: "effect differs from the first rule in policy_set",
			where: sql`effect IS DISTINCT FROM policy_set #> '{rules,0,effect}'`,
		},
	},
	{ table: "billing_accounts" },
	{
		table: "billing_accounts",
		filter: {
			label: "grace_ends_at IS NOT NULL",
			where: sql`grace_ends_at IS NOT NULL`,
		},
	},
	{ table: "billing_service_rate_cards" },
	{
		table: "billing_service_rate_cards",
		filter: {
			label: "provider_endpoint <> ''",
			where: sql`provider_endpoint <> ''`,
		},
	},
	{ table: "tedis" },
	{
		table: "tedis",
		filter: {
			label: "placement_id IS NOT NULL",
			where: sql`placement_id IS NOT NULL`,
		},
	},
	// No whole-table count: work_items is large.
	{
		table: "work_items",
		filter: {
			label: "metadata_executor IS NOT NULL",
			where: sql`metadata_executor IS NOT NULL`,
		},
	},
	{ table: "tedi_cron_executions" },
];

/** Longest one count may run, whatever is left of the report's time. */
const COUNT_BUDGET_MS = 8_000;

/**
 * How many rows still hold a value in columns no code is believed to read,
 * next to each table's total, so their owner can decide on dropping them. Also
 * the total of one ledger table. Each table is counted only when `to_regclass`
 * finds it. Counts only.
 */
export async function readUnusedTableCountsReport(
	db: DbQueryClient,
	input: { deadline: number },
): Promise<{ rows: UnusedTableCountReportRow[]; complete: boolean }> {
	const rows: UnusedTableCountReportRow[] = [];
	for (const { table, filter } of COUNTS) {
		const base = { table, filter: filter?.label ?? null };
		const budgetMs = Math.min(COUNT_BUDGET_MS, input.deadline - Date.now());
		if (budgetMs <= 0) {
			rows.push({ ...base, exists: null, rows: null, error: "deadline" });
			continue;
		}
		try {
			const [found] = (await db.all(
				sql`SELECT to_regclass(${table}::text) IS NOT NULL AS table_exists`,
			)) as Array<{ table_exists: boolean }>;
			if (!found?.table_exists) {
				rows.push({ ...base, exists: false, rows: null });
				continue;
			}
			const [counted] = await withinStatementBudget(
				db,
				db
					.select({ total: sql<number>`count(*)::int` })
					.from(sql`${sql.identifier(table)}`)
					.where(filter?.where),
				budgetMs,
			);
			rows.push({ ...base, exists: true, rows: counted?.total ?? null });
		} catch (error) {
			console.warn("[production-report] unused table count failed", {
				table,
				filter: base.filter,
				error: String((error as { cause?: unknown })?.cause ?? error),
			});
			rows.push({ ...base, exists: null, rows: null, error: "read_failed" });
		}
	}
	return { rows, complete: rows.every((row) => !row.error) };
}
