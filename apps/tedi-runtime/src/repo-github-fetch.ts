import { base64Bytes } from "./base64-bytes";
import {
	RepoAuthError,
	RepoNotFoundError,
	RepoRateLimitError,
	RepoSecondaryRateLimitError,
	RepoTimeoutError,
} from "./repo-errors";

const GH_ACCEPT = "application/vnd.github+json";
const GH_API_VERSION = "2022-11-28";
const USER_AGENT = "tedix-repo-api/1";
/** Longest a single GitHub request may take, including reading its body. */
export const GH_REQUEST_TIMEOUT_MS = 30_000;

export function ghHeaders(token: string): Record<string, string> {
	return {
		Authorization: `Bearer ${token}`,
		Accept: GH_ACCEPT,
		"X-GitHub-Api-Version": GH_API_VERSION,
		"User-Agent": USER_AGENT,
	};
}

export function toRepoTimeout(err: unknown, timeoutMs: number): unknown {
	return err instanceof Error && err.name === "TimeoutError"
		? new RepoTimeoutError(timeoutMs)
		: err;
}

export async function ghFetchResponse(
	url: string,
	token: string,
	accept = GH_ACCEPT,
	timeoutMs = GH_REQUEST_TIMEOUT_MS,
): Promise<Response> {
	let res: Response;
	try {
		res = await fetch(url, {
			headers: { ...ghHeaders(token), Accept: accept },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (err) {
		throw toRepoTimeout(err, timeoutMs);
	}
	if (!res.ok) await res.body?.cancel();

	if (res.status === 404) {
		// surface owner/repo from URL for a better message; caller catches and wraps
		throw new RepoNotFoundError("(unknown)", "(unknown)");
	}

	if (res.status === 401) {
		throw new RepoAuthError("GitHub returned 401 Unauthorized");
	}

	if (res.status === 403) {
		// Secondary rate-limit: Retry-After header (no x-ratelimit-reset)
		const retryAfter = res.headers.get("Retry-After");
		if (retryAfter !== null) {
			throw new RepoSecondaryRateLimitError(Number(retryAfter));
		}
		const resetHeader = res.headers.get("x-ratelimit-reset");
		// Rate limit 403 always includes x-ratelimit-remaining: 0
		if (resetHeader !== null) {
			throw new RepoRateLimitError(Number(resetHeader));
		}
		throw new RepoAuthError("GitHub returned 403 Forbidden");
	}

	if (!res.ok) {
		throw new Error(
			`GitHub API error: ${res.status} ${res.statusText} — ${url}`,
		);
	}

	return res;
}

export async function ghFetch<T>(url: string, token: string): Promise<T> {
	return (await ghFetchResponse(url, token)).json() as Promise<T>;
}

/** Decode a GitHub blob's content field per its encoding. */
export function decodeGhContent(content: string, encoding: string): string {
	if (encoding === "base64") {
		// GitHub wraps base64 at 60 chars with newlines; strip them
		const stripped = content.replace(/\n/g, "");
		// atob() alone yields a Latin-1 string: any multi-byte UTF-8 sequence
		// (em dashes, accents, emoji) survives as per-byte code points and the
		// later UTF-8 re-encode in utf8ToBase64() double-encodes it (e2 80 94
		// became c3 a2 c2 80 c2 94 in committed files). Decode the raw bytes
		// as UTF-8 instead.
		const bytes = base64Bytes(stripped);
		return new TextDecoder("utf-8").decode(bytes);
	}
	// "utf-8" returned for small text files in the Contents API
	return content;
}
