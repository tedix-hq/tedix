/** Dialect helpers shared by the provider pricing and attribution health queries. */

import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";

/** Boolean flag inside SUM(...): Postgres needs an int cast, SQLite sums 0/1. */
export function sumFlag(db: DbClient, flag: SQLWrapper): SQL {
	return coreStore(db) === "postgres" ? sql`(${flag})::int` : sql`${flag}`;
}
/** Postgres SUM(bigint) is numeric, which drivers return as text; whole totals stay bigint. */
export function wholeSum(db: DbClient, sum: SQLWrapper): SQL<number> {
	return coreStore(db) === "postgres"
		? sql<number>`(${sum})::bigint`
		: sql<number>`${sum}`;
}
/** SQLite `IS NOT` is null-safe inequality; Postgres spells it IS NOT DISTINCT FROM. */
export function notSame(
	db: DbClient,
	left: SQLWrapper,
	right: SQLWrapper,
): SQL {
	return coreStore(db) === "postgres"
		? sql`${left} IS NOT DISTINCT FROM ${right}`
		: sql`${left} IS NOT ${right}`;
}
