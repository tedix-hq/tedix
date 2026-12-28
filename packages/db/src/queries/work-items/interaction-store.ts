import { jsonRead, pgTextArray } from "../../core-store/pg-sql";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { getColumns, sql, type SQLWrapper } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";

export function interactionColumns(db: DbQueryClient) {
	const {
		source: _source,
		delegatedOwnerId: _delegatedOwnerId,
		...columns
	} = getColumns(workInteractions);
	return columns;
}

/** Preserve SQLite JSON type names where the interaction guards distinguish scalar kinds. */
export function interactionJsonType(
	db: object,
	column: SQLWrapper,
	path: readonly string[],
) {
	const value = jsonRead(column, path, "json");
	return sql`CASE jsonb_typeof(${value}) WHEN 'string' THEN 'text' WHEN 'boolean' THEN (${value})::text WHEN 'number' THEN CASE WHEN (${value})::text ~ '^-?[0-9]+$' THEN 'integer' ELSE 'real' END ELSE jsonb_typeof(${value}) END`;
}

export function removeInteractionPaths(
	db: object,
	column: SQLWrapper,
	paths: readonly (readonly string[])[],
) {
	let expression = sql`${column}`;
	for (const path of paths)
		expression = sql`(${expression} #- ${pgTextArray(path)}::text[])`;
	return expression;
}

export function interactionDay(db: object, value: SQLWrapper) {
	return sql`(extract(epoch FROM ${value}::timestamptz) / 86400.0)`;
}

export function interactionAuditTime(db: object, at: string) {
	const epoch = Math.floor(Date.parse(at) / 1000);
	return sql`to_timestamp(${epoch})`;
}
