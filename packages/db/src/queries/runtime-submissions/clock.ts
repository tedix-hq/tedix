import { sql } from "drizzle-orm";

/** Submission timestamps retain the existing UTC text format. */
export function submissionNow() {
	return sql`to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')`;
}
