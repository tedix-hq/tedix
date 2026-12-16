/**
 * GitHub API client for git-over-HTTPS repo access.
 *
 * Phase 1 (read): Trees/Blobs API — load repo file trees and blob content.
 * Phase 2 (write): Git data API for objects and PRs; GraphQL for fenced ref updates.
 *
 * All network goes through the tedi DO host — the Worker Loader isolate stays
 * network-blocked and reaches repo content only through workspace RPC.
 *
 * GitHub API truncation threshold: Trees API truncates at ~100k entries or ~7 MB
 * response. When `truncated:true` and `paths` is given, we fall back to the
 * Contents API per-path. Without paths, we throw `RepoTreeTruncatedError` — the
 * caller must supply explicit paths or use shallow sparse fetches.
 *
 * Blob size: the Git Blobs API returns base64 content; blobs >100 MB are not
 * accessible via the API (GitHub blocks them). The Contents API additionally
 * refuses files >1 MB — use `loadRepoFilesResult` + `readRepoBlob` for large files, not
 * the Contents API.
 *
 * Rate limits: unauthenticated = 60/h, authenticated = 5000/h, secondary rate
 * limits apply to bursts. `RepoRateLimitError` surfaces `resetAt` (epoch s) so
 * callers can back off. `RepoSecondaryRateLimitError` surfaces `retryAfter`
 * (seconds) for burst write operations (create-blob × N + tree + commit + ref).
 */

export const GH_API = "https://api.github.com";

export interface RepoBlobRef {
	path: string;
	sha: string;
	size: number;
}

/** True when s looks like a 40-char lowercase hex SHA. */
export function isSha(s: string): boolean {
	return /^[0-9a-f]{40}$/.test(s);
}
