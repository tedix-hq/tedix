/**
 * Parse a GitHub HTTPS URL into owner + repo.
 * Accepts https://github.com/owner/repo[.git] or github.com/owner/repo.
 * Returns null on any malformed input (fail-soft; no throw).
 */
export function parseRepoUrl(
	repoUrl: string,
): { owner: string; repo: string } | null {
	try {
		const raw = repoUrl.trim();
		const normalized =
			raw.startsWith("http://") || raw.startsWith("https://")
				? raw
				: `https://${raw}`;
		const url = new URL(normalized);
		if (url.hostname !== "github.com") return null;
		const parts = url.pathname
			.replace(/^\/+|\/+$/g, "")
			.replace(/\.git$/, "")
			.split("/");
		if (parts.length < 2) return null;
		const owner = parts[0]!;
		const repo = parts[1]!;
		const safe = /^[A-Za-z0-9._-]+$/;
		if (!safe.test(owner) || !safe.test(repo)) return null;
		return { owner, repo };
	} catch {
		return null;
	}
}
