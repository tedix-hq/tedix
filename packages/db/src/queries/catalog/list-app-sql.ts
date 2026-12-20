import { type SQL, type SQLWrapper, sql } from "drizzle-orm";
import type { DbClient as Database } from "../../client";
import { coreStore } from "../../core-store/dialect";

/**
 * SQLite LOWER() folds ASCII only. On Postgres, lower() under the "C" collation
 * folds the same letters; translate() did too, but cost about 40 times as much
 * on long descriptions (Work d73a062b).
 */
export function lowerLike(
	db: Database,
	expr: SQLWrapper,
	pattern: string,
): SQL {
	return coreStore(db) === "postgres"
		? sql`lower((${expr}) COLLATE "C") LIKE ${pattern}`
		: sql`LOWER(${expr}) LIKE ${pattern}`;
}

/** Catalog ids whose active tools match `pattern` in `text`. */
export function postgresToolMatches(text: SQL, pattern: string): SQL {
	return sql`SELECT "catalog_app_id" FROM catalog.app_catalog_mcp_tools
		WHERE "removed_at" IS NULL AND ${text} LIKE ${pattern}`;
}

export function lowerEq(db: Database, expr: SQLWrapper, value: string): SQL {
	return coreStore(db) === "postgres"
		? sql`lower((${expr}) COLLATE "C") = ${value}`
		: sql`LOWER(${expr}) = ${value}`;
}

export function asText(db: Database, column: SQLWrapper): SQL {
	return coreStore(db) === "postgres"
		? sql`${column}::text`
		: sql`CAST(${column} AS TEXT)`;
}
