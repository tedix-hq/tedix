import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { jsonRead } from "../core-store/pg-sql";
import { workItems } from "../schema-pg/core";

/** Reads a JSON boolean or number as 1 or 0. */
export function reportFlag(column: SQLWrapper, path: readonly string[]) {
	return sql`coalesce(${jsonRead(column, path, "number")}, CASE ${jsonRead(column, path, "boolean")} WHEN true THEN 1 WHEN false THEN 0 END)`;
}

export function observerFlag(
	_db: object,
	table: { metadata: SQLWrapper } = workItems,
) {
	return reportFlag(table.metadata, ["repositoryObserver"]);
}
export function openObservation(db: DbQueryClient) {
	return sql`${observerFlag(db)} = 1 AND ${workItems.disposition} IN ('proposed','accepted')`;
}
export function observationTime(value: SQL) {
	return sql`${value}::timestamptz`;
}
