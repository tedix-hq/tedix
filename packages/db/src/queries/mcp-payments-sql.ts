import { sql, type SQLWrapper } from "drizzle-orm";

export const nowTimestamp = sql`to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`;

export function createdAtGte(column: SQLWrapper, since: string) {
	return sql`${column}::timestamptz >= ${since}::timestamptz`;
}

export function realAmount(column: SQLWrapper) {
	return sql`CAST(${column} AS double precision)`;
}
