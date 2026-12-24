import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * lower() under the "C" collation folds ASCII only; translate() did the same
 * but cost about 40 times as much on long descriptions (Work d73a062b).
 */
export function lowerLike(expr: SQLWrapper, pattern: string): SQL {
	return sql`lower((${expr}) COLLATE "C") LIKE ${pattern}`;
}

/** Catalog ids whose active tools match `pattern` in `text`. */
export function postgresToolMatches(text: SQL, pattern: string): SQL {
	return sql`SELECT "catalog_app_id" FROM catalog.app_catalog_mcp_tools
		WHERE "removed_at" IS NULL AND ${text} LIKE ${pattern}`;
}

export function lowerEq(expr: SQLWrapper, value: string): SQL {
	return sql`lower((${expr}) COLLATE "C") = ${value}`;
}

export function asText(column: SQLWrapper): SQL {
	return sql`${column}::text`;
}
