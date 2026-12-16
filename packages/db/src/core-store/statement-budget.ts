import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreStore } from "./dialect";

/**
 * Run one read within `budgetMs` on Postgres. A caller that stops waiting at
 * its budget leaves the statement running, and it keeps the request's
 * connection and its background work alive until Postgres finishes it. The
 * setting lasts only for this atomic batch, so Postgres cancels the statement
 * (SQLSTATE 57014) at the budget. D1 and unbudgeted calls run as is.
 */
export async function withinStatementBudget<T>(
	db: DbQueryClient,
	query: Parameters<DbQueryClient["batch"]>[0][number] & PromiseLike<T[]>,
	budgetMs: number | undefined,
): Promise<T[]> {
	if (budgetMs === undefined || coreStore(db) !== "postgres")
		return await query;
	const [, rows] = await db.batch([
		db
			.select({ timeout: sql<string>`timeout` })
			.from(
				sql`set_config('statement_timeout', ${String(Math.max(1, Math.ceil(budgetMs)))}, true) AS timeout`,
			),
		query,
	]);
	return rows as T[];
}
