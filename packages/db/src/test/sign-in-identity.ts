const COLUMNS =
	"principal_identities (id, principal_type, principal_id, provider, issuer, subject)";

/** SQL that lets each user id sign in with the subject given for it. */
export function signInIdentities(subjects: Record<string, string>): string {
	const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
	const rows = Object.entries(subjects).map(
		([userId, subject]) =>
			`(${quote(`sign-in:${subject}`)}, 'user', ${quote(userId)}, 'descope', 'test', ${quote(subject)})`,
	);
	return `INSERT INTO ${COLUMNS} VALUES ${rows.join(", ")} ON CONFLICT DO NOTHING;`;
}

/** Starts a membership INSERT whose parameters also carry its sign-in subject. */
export function withSignIn(userId: string, subject: string): string {
	return `WITH sign_in AS (INSERT INTO ${COLUMNS}
		SELECT 'sign-in:' || ${subject}::text, 'user', ${userId}::text, 'descope', 'test', ${subject}::text
		WHERE ${userId}::text IS NOT NULL AND ${subject}::text IS NOT NULL ON CONFLICT DO NOTHING)`;
}
