import {
	RepoAuthError,
	RepoNotFoundError,
	RepoRateLimitError,
	RepoSecondaryRateLimitError,
} from "./repo-errors";
import {
	GH_REQUEST_TIMEOUT_MS,
	ghHeaders,
	toRepoTimeout,
} from "./repo-github-fetch";

/** POST/PATCH with a JSON body and GitHub error handling. */
export async function ghWrite<T>(
	url: string,
	method: "POST" | "PATCH",
	body: unknown,
	token: string,
	/** When true, a 422 response is returned as-is rather than thrown. */
	allow422 = false,
	timeoutMs = GH_REQUEST_TIMEOUT_MS,
): Promise<T> {
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		return await ghWriteWithSignal<T>(
			url,
			method,
			body,
			token,
			allow422,
			signal,
		);
	} catch (err) {
		throw toRepoTimeout(err, timeoutMs);
	}
}

async function ghWriteWithSignal<T>(
	url: string,
	method: "POST" | "PATCH",
	body: unknown,
	token: string,
	allow422: boolean,
	signal: AbortSignal,
): Promise<T> {
	const res = await fetch(url, {
		method,
		headers: {
			...ghHeaders(token),
			"Content-Type": "application/json",
		},
		body: JSON.stringify(body),
		signal,
	});

	if (allow422 && res.status === 422) {
		return res.json() as Promise<T>;
	}

	if (!res.ok) await res.body?.cancel();

	if (res.status === 404) {
		throw new RepoNotFoundError("(unknown)", "(unknown)");
	}

	if (res.status === 401) {
		throw new RepoAuthError("GitHub returned 401 Unauthorized");
	}

	if (res.status === 403) {
		// Secondary rate-limit: 403 + Retry-After header (no x-ratelimit-reset)
		const retryAfter = res.headers.get("Retry-After");
		if (retryAfter !== null) {
			throw new RepoSecondaryRateLimitError(Number(retryAfter));
		}
		// Primary rate-limit via 403 (x-ratelimit-reset)
		const resetHeader = res.headers.get("x-ratelimit-reset");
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

	return res.json() as Promise<T>;
}

/** Encode UTF-8 text as base64 without exceeding Worker argument limits. */
export function utf8ToBase64(content: string): string {
	const bytes = new TextEncoder().encode(content);
	const chunkSize = 0x8000;
	let binary = "";

	for (let offset = 0; offset < bytes.length; offset += chunkSize) {
		binary += String.fromCharCode(
			...bytes.subarray(offset, offset + chunkSize),
		);
	}

	return btoa(binary);
}
