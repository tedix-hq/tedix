import { sql, type SQLWrapper } from "drizzle-orm";
import { jsonParameter } from "../core-store/pg-sql";

export function unchanged(column: SQLWrapper, value: unknown) {
	const bound =
		value !== null && typeof value === "object" ? jsonParameter(value) : value;
	return sql`${column} IS NOT DISTINCT FROM ${bound}`;
}
