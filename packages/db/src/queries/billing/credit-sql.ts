/** Dialect-neutral scalar SQL helpers for the credit pool queries. */

import { type SQL, sql, type SQLWrapper } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreStore } from "../../core-store/dialect";

/** Scalar two-argument minimum: SQLite MIN(a, b), Postgres LEAST(a, b). */
export function sqlMin(db: DbClient, a: SQLWrapper, b: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`LEAST(${a}, ${b})`
		: sql`MIN(${a}, ${b})`;
}
/** Scalar two-argument maximum: SQLite MAX(a, b), Postgres GREATEST(a, b). */
export function sqlMax(db: DbClient, a: SQLWrapper, b: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`GREATEST(${a}, ${b})`
		: sql`MAX(${a}, ${b})`;
}
/** Ceiling division of non-negative safe integers, truncated like SQLite. */
function sqlCeilDiv(
	db: DbClient,
	numerator: SQLWrapper,
	denominator: SQLWrapper,
): SQL {
	return coreStore(db) === "postgres"
		? sql`floor((${numerator})::numeric / (${denominator})::numeric)::bigint`
		: sql`CAST((${numerator}) / (${denominator}) AS INTEGER)`;
}
