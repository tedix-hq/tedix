import { sql } from "drizzle-orm";
import { coreStore, jsonParameter, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";

export function jsonRows(db: DbQueryClient, rows: unknown) {
	return coreStore(db) === "postgres"
		? sql`jsonb_array_elements(${jsonParameter(db, rows)})`
		: sql`json_each(${jsonParameter(db, rows)})`;
}

export function rowField(
	db: DbQueryClient,
	field: string,
	kind: "text" | "number" | "json" = "text",
) {
	return jsonRead(db, sql`value`, [field], kind);
}
