import type { SQL } from "drizzle-orm";

export interface PreflightCheck {
	check: string;
	/** A table a migration may have dropped; the check runs only while it exists. */
	table?: string;
	/** Most rows the check returns, when not the default. */
	maxRows?: number;
	statement: SQL;
}
