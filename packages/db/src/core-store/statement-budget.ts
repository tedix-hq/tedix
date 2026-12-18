import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { coreStore } from "./dialect";

/**
 * Run one read within `budgetMs` on Postgres. A caller that stops waiting at
 * its budget leaves the statement running, and it keeps the request's
 * connection and its background work alive until Postgres finishes it. The
 * setting lasts only for this atomic batch, so Postgres cancels the statement
 * (SQLSTATE 57014) at the budget. D1 and unbudgeted calls run as is.
 *
 * `serial` also turns off parallel workers for the read. A LIMIT over a
 * materialized match stops the leader early, but each worker keeps scanning
 * its share of the matches until the leader shuts the Gather down.
 */
export async function withinStatementBudget<T>(
	db: DbQueryClient,
	query: Parameters<DbQueryClient["batch"]>[0][number] & PromiseLike<T[]>,
	budgetMs: number | undefined,
	options: { serial?: boolean } = {},
): Promise<T[]> {
	if (budgetMs === undefined || coreStore(db) !== "postgres")
		return await query;
	const timeout = String(Math.max(1, Math.ceil(budgetMs)));
	const [, rows] = await db.batch([
		db
			.select({ timeout: sql<string>`timeout` })
			.from(
				options.serial
					? sql`set_config('statement_timeout', ${timeout}, true) AS timeout, set_config('max_parallel_workers_per_gather', '0', true) AS serial`
					: sql`set_config('statement_timeout', ${timeout}, true) AS timeout`,
			),
		query,
	]);
	return rows as T[];
}
