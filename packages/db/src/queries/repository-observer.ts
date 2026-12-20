import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, jsonRead } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	openRepositoryObservation,
	workItems as d1WorkItems,
} from "../schema/work-items";

/** D1 generates `repository_observer` from metadata; Postgres reads metadata. */
export function observerFlag(
	db: object,
	table: { repositoryObserver: SQLWrapper; metadata: SQLWrapper } = coreTable(
		db,
		d1WorkItems,
	),
) {
	return coreStore(db) === "d1"
		? sql`${table.repositoryObserver}`
		: jsonRead(db, table.metadata, ["repositoryObserver"], "number");
}
export function openObservation(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	return coreStore(db) === "d1"
		? openRepositoryObservation
		: sql`${observerFlag(db)} = 1 AND ${workItems.disposition} IN ('proposed','accepted')`;
}
export function reportFlag(
	db: DbQueryClient,
	column: SQLWrapper,
	path: readonly string[],
) {
	return coreStore(db) === "d1"
		? jsonRead(db, column, path)
		: sql`coalesce(${jsonRead(db, column, path, "number")}, CASE ${jsonRead(db, column, path, "boolean")} WHEN true THEN 1 WHEN false THEN 0 END)`;
}
export function observationTime(db: DbQueryClient, value: SQL) {
	return coreStore(db) === "d1"
		? sql`julianday(${value})`
		: sql`${value}::timestamptz`;
}
