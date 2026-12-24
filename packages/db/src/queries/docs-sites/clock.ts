import { sql } from "drizzle-orm";

/** Registry timestamps are UTC text, not timestamptz. */
export const docsNow = sql`to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`;
