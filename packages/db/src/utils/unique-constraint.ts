const POSTGRES_UNIQUE_VIOLATION = "23505";
const MAX_CAUSE_DEPTH = 8;

export function isPostgresUniqueViolation(error: unknown): boolean {
	if (!error || typeof error !== "object") return false;
	const fields = error as { code?: unknown; sqlState?: unknown };
	return (
		fields.code === POSTGRES_UNIQUE_VIOLATION ||
		fields.sqlState === POSTGRES_UNIQUE_VIOLATION
	);
}

/**
 * Detect a unique-index violation. D1 reports `UNIQUE constraint failed: ...`;
 * Postgres reports SQLSTATE 23505. Drizzle wraps the driver error in a
 * `DrizzleQueryError` whose own message is the SQL, so the cause chain is
 * walked too.
 */
export function isUniqueConstraintError(error: unknown): boolean {
	let cursor: unknown = error;
	for (let depth = 0; cursor && depth < MAX_CAUSE_DEPTH; depth++) {
		if (isPostgresUniqueViolation(cursor)) return true;
		const message =
			cursor instanceof Error
				? cursor.message
				: typeof cursor === "string"
					? cursor
					: "";
		if (/unique constraint|SQLITE_CONSTRAINT_UNIQUE/i.test(message)) {
			return true;
		}
		cursor =
			typeof cursor === "object" ? (cursor as { cause?: unknown }).cause : null;
	}
	return false;
}
