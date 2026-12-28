/**
 * Work bf90f6c8: every row of the four leftover tables that the deferred
 * migration 20261209140358_drop-wave-1c-leftover-tables drops, for the private
 * backup the owner asked for before the drop. Rows can hold customer content,
 * so callers keep them out of reports, Work and the repository.
 */
import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

export const LEFTOVER_TABLES = [
	"items",
	"jobs",
	"app_templates",
	"memory_fact_citation_backfills",
] as const;
export type LeftoverTable = (typeof LEFTOVER_TABLES)[number];

export interface LeftoverTableRows {
	/** Absent tables are left out. */
	tables: Partial<Record<LeftoverTable, unknown[]>>;
	/** widget_events keeps every row; its counts are compared before and after the drop. */
	widgetEvents: { rows: number; withItemId: number };
}

export async function readLeftoverTableRows(
	db: DbQueryClient,
): Promise<LeftoverTableRows> {
	const tables: LeftoverTableRows["tables"] = {};
	for (const table of LEFTOVER_TABLES) {
		const [found] = (await db.all(
			sql`SELECT to_regclass(${table}::text) IS NOT NULL AS table_exists`,
		)) as Array<{ table_exists: boolean }>;
		if (!found?.table_exists) continue;
		const rows = (await db.all(
			sql`SELECT to_jsonb(t) AS row FROM ${sql.identifier(table)} AS t ORDER BY to_jsonb(t)::text`,
		)) as Array<{ row: unknown }>;
		tables[table] = rows.map(({ row }) =>
			typeof row === "string" ? JSON.parse(row) : row,
		);
	}
	const [events] = (await db.all(
		sql`SELECT count(*)::int AS rows, count(item_id)::int AS "withItemId" FROM widget_events`,
	)) as Array<{ rows: number; withItemId: number }>;
	return {
		tables,
		widgetEvents: {
			rows: Number(events?.rows ?? 0),
			withItemId: Number(events?.withItemId ?? 0),
		},
	};
}
