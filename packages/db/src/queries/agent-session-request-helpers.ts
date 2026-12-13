import { sql, type SQLWrapper } from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { coreStore, jsonParameter } from "../core-store/dialect";

export function sessionAlias<T extends Parameters<typeof sqliteAlias>[0]>(
	db: object,
	table: T,
	name: string,
): T {
	return (
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)(table, name)
			: sqliteAlias(table, name)
	) as T;
}
export function unchanged(db: object, column: SQLWrapper, value: unknown) {
	const bound =
		value !== null && typeof value === "object"
			? jsonParameter(db, value)
			: value;
	return coreStore(db) === "postgres"
		? sql`${column} IS NOT DISTINCT FROM ${bound}`
		: sql`${column} IS ${value !== null && typeof value === "object" ? JSON.stringify(value) : value}`;
}
