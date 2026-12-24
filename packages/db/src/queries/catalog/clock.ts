import { sql } from "drizzle-orm";

/** Catalog timestamps keep the UTC `YYYY-MM-DD HH24:MI:SS` text format. */
export function catalogNow() {
	return sql`to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`;
}
