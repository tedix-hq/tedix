import type { RepoCommitRevisionExpectation } from "@tedix/api-contract/schemas/repo-commit-write";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { parseRepoCommitLedgerChanges } from "./repo-commit-declaration";
import { parseRepoCommitLedgerRevisionExpectation } from "./repo-commit-payload";
import {
	RepoAuthError,
	RepoNotFoundError,
	RepoRateLimitError,
	RepoSecondaryRateLimitError,
	RepoTimeoutError,
	RepoUnsafeRefError,
	RepoStaleRevisionError,
} from "./repo-errors";

export {
	classifyRepoCommitRisk,
	REPO_COMMIT_WRITE_KIND,
} from "@tedix/api-contract/schemas/repo-commit-write";
export {
	buildRepoCommitPayload,
	type BuildRepoCommitPayloadInput,
	parseRepoCommitLedgerRevisionExpectation,
	readReviewedRepoBase,
	type RepoCommitChangeSet,
} from "./repo-commit-payload";

export type RepoCommitExecuteResult =
	| { ok: true; commitSha: string; branchRef: string; prUrl?: string }
	| {
			ok: false;
			error: string;
			code: string;
			detail?: Record<string, unknown> & { commitSha?: string };
	  };

/** Row shape from the DO-SQLite ledger (only what executeRepoCommitFromLedger needs). */
export interface RepoCommitLedgerRow {
	id: string;
	owner: string;
	repo: string;
	baseRef: string;
	branch: string;
	message: string;
	/** JSON-serialized { changes: {path, content|null}[] }. */
	changesJson: string;
	openPr: number | boolean;
	prBase: string | null;
}

export interface RepoCommitDeps {
	/** Decrypt and return the GitHub PAT for this tedi, or null on failure. */
	decryptPat: () => Promise<string | null>;
	commitRepoChanges: (args: {
		owner: string;
		repo: string;
		baseRef: string;
		branch: string;
		message: string;
		changes: { path: string; content: string | null }[];
		token: string;
		revisionExpectation: RepoCommitRevisionExpectation;
	}) => Promise<{ commitSha: string; branchRef: string }>;
	openPullRequest: (args: {
		owner: string;
		repo: string;
		head: string;
		base: string;
		title: string;
		body: string;
		token: string;
	}) => Promise<{ url: string; number: number }>;
}

/**
 * Core executor — pure and injectable for unit testing.
 *
 * Reads the change set from the ledger row, obtains the PAT via deps.decryptPat
 * (PAT never leaks into the result), commits the changes, and optionally opens
 * a PR. Maps every RepoError to a structured code. Never throws.
 */
export async function executeRepoCommitFromLedger(args: {
	deps: RepoCommitDeps;
	row: RepoCommitLedgerRow;
}): Promise<RepoCommitExecuteResult> {
	const { deps, row } = args;

	const changes = parseRepoCommitLedgerChanges(row.changesJson);
	if (!changes) {
		return {
			ok: false,
			error: "Malformed changesJson in ledger row",
			code: "invalid_changes_json",
		};
	}

	let pat: string | null;
	const revisionExpectation = parseRepoCommitLedgerRevisionExpectation(
		row.changesJson,
	);
	if (!revisionExpectation?.exactTreeValidation)
		return {
			ok: false,
			error: "A fresh exact-revision proposal is required",
			code: "repo_revision_missing",
		};
	try {
		pat = await deps.decryptPat();
	} catch {
		return {
			ok: false,
			error: "PAT decryption failed",
			code: "pat_decrypt_failed",
		};
	}
	if (!pat) {
		return {
			ok: false,
			error: "No GitHub PAT available",
			code: "no_github_pat",
		};
	}

	let commitResult: { commitSha: string; branchRef: string };
	try {
		commitResult = await deps.commitRepoChanges({
			owner: row.owner,
			repo: row.repo,
			baseRef: row.baseRef,
			branch: row.branch,
			message: row.message,
			changes,
			token: pat,
			revisionExpectation,
		});
	} catch (err) {
		// PAT stays local — it must never appear in the mapped error result
		console.warn("[repo_commit_execute] error", {
			exception: exceptionTopology(err),
		});
		return mapRepoError(err);
	}

	// Open PR if requested
	if (row.openPr && row.prBase) {
		try {
			const pr = await deps.openPullRequest({
				owner: row.owner,
				repo: row.repo,
				head: row.branch,
				base: row.prBase,
				title: row.message.split(/\r?\n/, 1)[0] ?? "",
				body: "",
				token: pat,
			});
			// PAT is no longer referenced after this point
			return {
				ok: true,
				commitSha: commitResult.commitSha,
				branchRef: commitResult.branchRef,
				prUrl: pr.url,
			};
		} catch (err) {
			console.warn("[repo_commit_execute] openPullRequest failed", {
				exception: exceptionTopology(err),
			});
			return {
				ok: false,
				error: "Commit published, but opening the pull request failed",
				code: "pr_open_failed",
				detail: commitResult,
			};
		}
	}

	return {
		ok: true,
		commitSha: commitResult.commitSha,
		branchRef: commitResult.branchRef,
	};
}

/** Map a repo-api error without using the thrown message. */
function mapRepoError(err: unknown): RepoCommitExecuteResult {
	if (err instanceof RepoStaleRevisionError) {
		return {
			ok: false,
			error:
				"Update the checkout, resolve conflicts, and propose the commit again",
			code: "repo_revision_stale",
		};
	}
	if (err instanceof RepoNotFoundError) {
		return {
			ok: false,
			error: "Repository not found or not accessible",
			code: "repo_not_found",
		};
	}
	if (err instanceof RepoAuthError) {
		return {
			ok: false,
			error: "GitHub authentication failed",
			code: "github_auth_failed",
		};
	}
	if (err instanceof RepoRateLimitError) {
		return {
			ok: false,
			error: "GitHub rate limit exceeded",
			code: "rate_limited",
			detail: { resetAt: err.resetAt },
		};
	}
	if (err instanceof RepoSecondaryRateLimitError) {
		return {
			ok: false,
			error: "GitHub secondary rate limit hit",
			code: "secondary_rate_limited",
			detail: { retryAfter: err.retryAfter },
		};
	}
	if (err instanceof RepoTimeoutError) {
		return {
			ok: false,
			error: "GitHub did not respond in time",
			code: "github_timeout",
			detail: { retryable: true },
		};
	}
	if (err instanceof RepoUnsafeRefError) {
		return {
			ok: false,
			error: "Unsafe ref or path segment rejected",
			code: "invalid_path",
		};
	}
	return {
		ok: false,
		error: "Commit operation failed",
		code: "repo_commit_failed",
	};
}
