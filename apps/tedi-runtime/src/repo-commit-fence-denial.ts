/** Marker prefix stored in `repo_commit_executions.error` for a fence denial.
 * Lets the tool result render a denial AS a denial rather than as a generic
 * failure. */
export const REPO_COMMIT_FENCE_DENIAL_PREFIX = "publish_fence_denied:";

export type RepoCommitFenceDenialCode =
	/** The changeset about to be pushed could not be read or parsed. */
	| "fence_unverifiable"
	/** No declaration was recorded for this ledger row at propose time. */
	| "fence_undeclared"
	/** The declaration exists but was recorded under a different fence version. */
	| "fence_version_mismatch"
	| "fence_revision_missing"
	/** The operator approval could not be read, parsed, or is not a repo commit. */
	| "fence_approval_unreadable"
	/** The row carries no approval to verify against. */
	| "fence_approval_missing"
	/** The approval names a different execution ledger row. */
	| "fence_ledger_mismatch"
	/** The push target differs from the declared/approved target. */
	| "fence_target_mismatch"
	/** The bytes about to be pushed differ from what was declared/approved. */
	| "fence_content_mismatch";

export const REPO_COMMIT_FENCE_DENIAL_REASONS: Readonly<
	Record<RepoCommitFenceDenialCode, string>
> = {
	fence_unverifiable:
		"the changeset about to be published could not be read, so it cannot be checked against the approval",
	fence_revision_missing:
		"the proposal has no exact repository revisions; refresh the checkout and propose again",
	fence_undeclared:
		"no publish declaration was recorded for this commit, so there is nothing binding the approval to these bytes",
	fence_version_mismatch:
		"the publish declaration was recorded under a different fence version and cannot be compared",
	fence_approval_unreadable:
		"the operator approval record could not be read or is not a repo_commit approval",
	fence_approval_missing:
		"this commit is not linked to an operator approval, so no approved action authorizes the push",
	fence_ledger_mismatch:
		"the linked approval authorizes a different commit execution, not this one",
	fence_target_mismatch:
		"the push target (repository, base, branch, message or PR settings) differs from what was approved",
	fence_content_mismatch:
		"the file contents about to be published differ from the changeset that was declared and approved",
};

/** The `error` string persisted for a denial. */
export function repoCommitFenceDenialError(
	code: RepoCommitFenceDenialCode,
): string {
	return `${REPO_COMMIT_FENCE_DENIAL_PREFIX}${code}`;
}

export interface RepoCommitFenceDenial {
	code: RepoCommitFenceDenialCode;
	reason: string;
}

/** Recognize a persisted fence denial. Returns null for any other error. */
export function parseRepoCommitFenceDenial(
	error: string | null | undefined,
): RepoCommitFenceDenial | null {
	if (typeof error !== "string") return null;
	if (!error.startsWith(REPO_COMMIT_FENCE_DENIAL_PREFIX)) return null;
	const code = error.slice(REPO_COMMIT_FENCE_DENIAL_PREFIX.length);
	if (!(code in REPO_COMMIT_FENCE_DENIAL_REASONS)) return null;
	const typed = code as RepoCommitFenceDenialCode;
	return { code: typed, reason: REPO_COMMIT_FENCE_DENIAL_REASONS[typed] };
}
