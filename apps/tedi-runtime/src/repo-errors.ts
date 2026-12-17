export class RepoNotFoundError extends Error {
	readonly name = "RepoNotFoundError";
	constructor(owner: string, repo: string) {
		super(`Repository ${owner}/${repo} not found or not accessible`);
	}
}

export class RepoAuthError extends Error {
	readonly name = "RepoAuthError";
	constructor(message = "GitHub authentication failed") {
		super(message);
	}
}

export class RepoStaleRevisionError extends Error {
	readonly name = "RepoStaleRevisionError";
	constructor() {
		super(
			"Repository revisions changed; update the checkout, resolve conflicts and propose again",
		);
	}
}

export class RepoRateLimitError extends Error {
	readonly name = "RepoRateLimitError";
	readonly resetAt: number;
	constructor(resetAt: number) {
		const resetDate = new Date(resetAt * 1000);
		super(
			Number.isFinite(resetDate.getTime())
				? `GitHub rate limit exceeded; resets at ${resetDate.toISOString()}`
				: "GitHub rate limit exceeded",
		);
		this.resetAt = resetAt;
	}
}

export class RepoTreeTruncatedError extends Error {
	readonly name = "RepoTreeTruncatedError";
	constructor(owner: string, repo: string, ref: string) {
		super(
			`Tree for ${owner}/${repo}@${ref} was truncated by GitHub (>100k entries or >7 MB). ` +
				"Pass explicit `paths` prefixes to enable per-path Contents API fallback.",
		);
	}
}

export class RepoSecondaryRateLimitError extends Error {
	readonly name = "RepoSecondaryRateLimitError";
	readonly retryAfter: number;
	constructor(retryAfter: number) {
		super(`GitHub secondary rate limit hit; retry after ${retryAfter}s`);
		this.retryAfter = retryAfter;
	}
}

/** GitHub did not answer within the request timeout. Safe to retry the call. */
export class RepoTimeoutError extends Error {
	readonly name = "RepoTimeoutError";
	readonly retryable = true;
	constructor(readonly timeoutMs: number) {
		super(`GitHub did not respond within ${timeoutMs}ms`);
	}
}

export class RepoUnsafeRefError extends Error {
	readonly name = "RepoUnsafeRefError";
	constructor(value: string) {
		super(`Unsafe ref/path segment rejected: "${value}"`);
	}
}

/** Size of one requested path selector, measured from tree metadata. */
export interface RepoSelectionPathSize {
	path: string;
	fileCount: number;
	bytes: number;
}

/** What a path selection would load, measured before any blob is fetched. */
export interface RepoSelectionSummary {
	fileCount: number;
	totalBytes: number;
	/** Largest selectors first, at most {@link REPO_SELECTION_BREAKDOWN_LIMIT}. */
	paths: RepoSelectionPathSize[];
}

export const REPO_SELECTION_BREAKDOWN_LIMIT = 20;

/**
 * A path selection exceeds the caller's file or byte budget. Thrown from
 * tree metadata before any blob is downloaded, or as soon as downloaded bytes
 * pass the budget, so an over-broad selection never accumulates in memory.
 */
export class RepoSelectionTooLargeError extends Error {
	readonly name = "RepoSelectionTooLargeError";
	constructor(
		readonly reason: "file_count" | "bytes",
		readonly selection: RepoSelectionSummary,
		readonly limits: { maxFiles?: number; maxBytes?: number },
	) {
		super(
			`Repository path selection is too large (${selection.fileCount} files, ${selection.totalBytes} bytes)`,
		);
	}
}
