import { sql } from "drizzle-orm";
import type { DbClient } from "../client";

/** Open connections to the whole Postgres server and its limit. */
export async function readPostgresConnections(
	db: DbClient,
): Promise<{ used: number; max: number }> {
	// pg_stat_database is readable by every role; pg_stat_activity is not.
	const [row] = await db
		.select({
			used: sql<number>`(select coalesce(sum(numbackends), 0) from pg_stat_database)`
				.mapWith(Number)
				.as("used_connections"),
			max: sql<number>`current_setting('max_connections')::int`
				.mapWith(Number)
				.as("max_connections"),
		})
		.from(sql`(select 1) as one`);
	if (!row) throw new Error("Postgres returned no connection count");
	return row;
}
