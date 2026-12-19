import { type SQL, sql } from "drizzle-orm";

export function continuityPgTime(value: SQL): SQL {
	return sql`CASE WHEN pg_input_is_valid(${value}::text, 'timestamp with time zone') THEN
  CASE WHEN ${value}::text ~ '(Z|[+-][0-9]{2}:[0-9]{2})$' THEN ${value}::timestamptz ELSE ${value}::timestamp AT TIME ZONE 'UTC' END END`;
}

export function continuityPgTimestamp(value: SQL) {
	return sql<
		string | null
	>`to_char(${value} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
}
