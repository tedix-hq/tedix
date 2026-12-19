import type { DoSqlRunner } from "./brain-bridge-do";
import type { RepoCommitDeclaration } from "./repo-commit-declaration";

export interface RepoCommitDeclarationRow {
	ledgerId: string;
	declarationJson: string;
	publishedCommitSha: string | null;
	createdAt: number;
	updatedAt: number;
}

/**
 * Declarations live in their own table, separate from
 * `repo_commit_executions`. The changeset writer and the declaration are not
 * the same row on purpose: the fence is the record of what was asked for, not
 * part of the payload it constrains.
 */
export class RepoCommitFenceStore {
	private readonly runner: DoSqlRunner;
	private schemaReady = false;

	constructor(runner: DoSqlRunner) {
		this.runner = runner;
	}

	ensureSchema(): void {
		if (this.schemaReady) return;
		this.runner.sql`
			CREATE TABLE IF NOT EXISTS repo_commit_declarations (
				ledgerId TEXT PRIMARY KEY,
				declarationJson TEXT NOT NULL,
				publishedCommitSha TEXT,
				createdAt INTEGER NOT NULL,
				updatedAt INTEGER NOT NULL
			)
		`;
		this.schemaReady = true;
	}

	/**
	 * Record the declaration for a ledger row. Write-once: a second call for the
	 * same ledger id leaves the original in place, so a later propose cannot
	 * re-declare an already-declared commit into whatever it now holds.
	 */
	declare(ledgerId: string, declaration: RepoCommitDeclaration): void {
		this.ensureSchema();
		const now = Date.now();
		this.runner.sql`
			INSERT OR IGNORE INTO repo_commit_declarations
				(ledgerId, declarationJson, publishedCommitSha, createdAt, updatedAt)
			VALUES (${ledgerId}, ${JSON.stringify(declaration)}, ${null}, ${now}, ${now})
		`;
	}

	/** Raw declaration JSON for a ledger row, or null when never declared. */
	getDeclarationJson(ledgerId: string): string | null {
		this.ensureSchema();
		const rows = this.runner.sql<RepoCommitDeclarationRow>`
			SELECT ledgerId, declarationJson, publishedCommitSha, createdAt, updatedAt
			FROM repo_commit_declarations
			WHERE ledgerId = ${ledgerId}
			LIMIT 1
		`;
		return rows[0]?.declarationJson ?? null;
	}

	get(ledgerId: string): RepoCommitDeclarationRow | null {
		this.ensureSchema();
		const rows = this.runner.sql<RepoCommitDeclarationRow>`
			SELECT ledgerId, declarationJson, publishedCommitSha, createdAt, updatedAt
			FROM repo_commit_declarations
			WHERE ledgerId = ${ledgerId}
			LIMIT 1
		`;
		return rows[0] ?? null;
	}

	/** Bind the declaration to the commit it actually produced. Written once,
	 * after a successful publish. */
	recordPublishedCommit(ledgerId: string, commitSha: string): void {
		this.ensureSchema();
		const now = Date.now();
		this.runner.sql`
			UPDATE repo_commit_declarations
			SET publishedCommitSha = ${commitSha}, updatedAt = ${now}
			WHERE ledgerId = ${ledgerId} AND publishedCommitSha IS NULL
		`;
	}
}
