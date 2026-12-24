import { sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { jsonParameter, jsonRead } from "../../core-store/pg-sql";

export function jsonRows(rows: unknown) {
	return sql`jsonb_array_elements(${jsonParameter(rows)})`;
}

export function rowField(
	field: string,
	kind: "text" | "number" | "json" = "text",
) {
	return jsonRead(sql`value`, [field], kind);
}
