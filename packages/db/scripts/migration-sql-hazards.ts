const destructivePatterns = [
	{ label: "DROP TABLE", pattern: /\bDROP\s+TABLE\b/i },
	{ label: "DROP COLUMN", pattern: /\bDROP\s+COLUMN\b/i },
	{ label: "table rename", pattern: /\bALTER\s+TABLE\b[^;]*\bRENAME\b/i },
	{ label: "table recreation", pattern: /\b__new_[a-z0-9_]+\b/i },
	{
		label: "foreign keys disabled",
		pattern: /\bPRAGMA\s+foreign_keys\s*=\s*OFF\b/i,
	},
	{ label: "row deletion", pattern: /\bDELETE\s+FROM\b/i },
] as const;

const migrationStatementBreakpoint = /-->\s*statement-breakpoint/gi;
const sqlCommentsAndQuotedLiterals =
	/--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|'(?:''|[^'])*'|"(?:[^"]|"")*"|`(?:``|[^`])*`/g;

function inspectRemoteCompatibility(sql: string): string[] {
	const hasNestedTriggerCase = sql
		.split(migrationStatementBreakpoint)
		.some((statement) => {
			const executableSql = statement.replace(
				sqlCommentsAndQuotedLiterals,
				" ",
			);
			return (
				/\bCREATE\s+TRIGGER\b/i.test(executableSql) &&
				/\bCASE\b/i.test(executableSql)
			);
		});
	return hasNestedTriggerCase ? ["nested CASE inside CREATE TRIGGER"] : [];
}

/**
 * `PRAGMA foreign_keys` is connection-scoped and a no-op inside the transaction
 * D1 applies a migration in, so it only makes a table rebuild look protected.
 * Unlike `destructivePatterns`, no directive can satisfy it.
 */
export const DISABLES_FOREIGN_KEYS =
	/\bPRAGMA\s+foreign_keys\s*=\s*(OFF|0|false)\b/i;

const destructiveReviewDirective =
	/^--\s*tedix:\s*destructive-reviewed\s+Work-Item:\s*[0-9a-f-]{36}\s*$/im;

export function inspectMigration(
	name: string,
	sql: string,
): {
	destructive: string[];
	remoteIncompatible: string[];
	reviewed: boolean;
} {
	if (!sql.trim()) throw new Error(`${name}: migration is empty`);
	const destructive = destructivePatterns
		.filter(({ pattern }) => pattern.test(sql))
		.map(({ label }) => label);
	const remoteIncompatible = inspectRemoteCompatibility(sql);
	return {
		destructive,
		remoteIncompatible,
		reviewed: destructiveReviewDirective.test(sql),
	};
}
