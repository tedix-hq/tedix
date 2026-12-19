/** Drizzle's statement separator inside a generated migration file. */
const STATEMENT_BREAKPOINT = "--> statement-breakpoint";

export function splitMigrationStatements(sql: string): string[] {
	return sql
		.split(STATEMENT_BREAKPOINT)
		.map((statement) => statement.trim())
		.filter((statement) => statement.length > 0);
}
