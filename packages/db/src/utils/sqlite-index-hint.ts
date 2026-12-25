import { sql, type SQL, type SQLWrapper } from "drizzle-orm";

/**
 * SQLite's unary plus makes a term unusable for index selection. Use it only
 * in SQL for a D1 or Durable Object SQLite store: Postgres reads
 * `+text_column` as a missing operator. `lint:db-access` rejects a literal
 * `sql\`+${...}\`` elsewhere.
 */
export function sqliteIndexHint(column: SQLWrapper): SQL {
	return sql`+${column}`;
}
