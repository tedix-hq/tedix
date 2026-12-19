import { parseRepoCommitLedgerRevisionExpectation } from "./repo-commit";
import type { RepoCommitRow } from "./repo-commit-store";

export function repoCommitStatusSnapshot(
	row: RepoCommitRow | null,
): Record<string, unknown> | null {
	if (!row) return null;
	return {
		id: row.id,
		approvalRequestId: row.approvalRequestId,
		owner: row.owner,
		repo: row.repo,
		baseRef: row.baseRef,
		revisionExpectation: parseRepoCommitLedgerRevisionExpectation(
			row.changesJson,
		),
		branch: row.branch,
		message: row.message,
		openPr: row.openPr === 1,
		prBase: row.prBase,
		riskTier: row.riskTier,
		status: row.status,
		commitSha: row.commitSha,
		prUrl: row.prUrl,
		error: row.error,
		createdAt: new Date(row.createdAt).toISOString(),
		updatedAt: new Date(row.updatedAt).toISOString(),
	};
}
