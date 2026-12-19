/**
 * SQL fragments shared by the MCP payment query modules, written once for
 * both the D1 and Postgres core stores.
 */

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreStore, jsonParameter } from "../core-store/dialect";

/** Text timestamp in the stores' shared `YYYY-MM-DD HH24:MI:SS` UTC format. */
export function nowTimestamp(db: DbClient): SQL {
	return coreStore(db) === "postgres"
		? sql`to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`
		: sql`(CURRENT_TIMESTAMP)`;
}

/** `datetime(column) >= datetime(since)` on D1; timestamptz comparison on Postgres. */
export function createdAtGte(
	db: DbClient,
	column: SQLWrapper,
	since: string,
): SQL {
	return coreStore(db) === "postgres"
		? sql`CAST(${column} AS timestamptz) >= CAST(${since} AS timestamptz)`
		: sql`datetime(${column}) >= datetime(${since})`;
}

/** REAL on D1, double precision on Postgres, for summing the text amount. */
export function realAmount(db: DbClient, column: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`CAST(${column} AS double precision)`
		: sql`CAST(${column} AS REAL)`;
}

/** JSON null stays JSON; absent values stay SQL NULL on both stores. */
export function jsonColumn(db: DbClient, value: unknown): SQL {
	return value === undefined || value === null
		? sql`NULL`
		: jsonParameter(db, value);
}
