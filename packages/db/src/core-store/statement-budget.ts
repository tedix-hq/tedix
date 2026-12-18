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
 *
 * `noJit` turns off JIT compilation for the read; see `withoutJit`.
 */
export async function withinStatementBudget<T>(
	db: DbQueryClient,
	query: Parameters<DbQueryClient["batch"]>[0][number] & PromiseLike<T[]>,
	budgetMs: number | undefined,
	options: { serial?: boolean; noJit?: boolean } = {},
): Promise<T[]> {
	if (budgetMs === undefined || coreStore(db) !== "postgres")
		return await query;
	const timeout = String(Math.max(1, Math.ceil(budgetMs)));
	const settings = [
		sql`set_config('statement_timeout', ${timeout}, true) AS timeout`,
	];
	if (options.serial)
		settings.push(
			sql`set_config('max_parallel_workers_per_gather', '0', true) AS serial`,
		);
	if (options.noJit) settings.push(sql`set_config('jit', 'off', true) AS jit`);
	const [, rows] = await db.batch([
		db
			.select({ timeout: sql<string>`timeout` })
			.from(sql.join(settings, sql`, `)),
		query,
	]);
	return rows as T[];
}

/**
 * Put first in a Postgres batch to turn off JIT compilation for the rest of
 * that batch. A large report whose range joins the planner overestimates by
 * orders of magnitude crosses the JIT cost thresholds, and compiling its JSON
 * expressions took seconds per statement for a few thousand rows.
 */
export function withoutJit(db: DbQueryClient) {
	return db
		.select({ jit: sql<string>`jit` })
		.from(sql`set_config('jit', 'off', true) AS jit`);
}
