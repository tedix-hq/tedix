const CODE_HOST_API = "https://api.github.com";
const API_VERSION = "2022-11-28";
const USER_AGENT = "tedix-repo-api/1";
const REQUEST_TIMEOUT_MS = 15_000;
const JSON_BYTES = 2_000_000;

export type RepositoryConnection =
	| { ok: true; owner: string; repo: string; branch?: string; token: string }
	| { ok: false; error: string };

export type ConnectedRepository = Extract<
	RepositoryConnection,
	{ ok: true }
> & {
	name: string;
};

/** A refusal whose message is safe to show the model. Never carries a token. */
export class RepositoryReadError extends Error {
	readonly name = "RepositoryReadError";
}

export class RepositoryReadLimitError extends RepositoryReadError {}

const timeoutError = () =>
	new RepositoryReadLimitError("The code host did not answer in time");

async function awaitResponse(
	response: Promise<Response>,
	signal: AbortSignal,
): Promise<Response> {
	const onAbort = Promise.withResolvers<never>();
	const abort = () => onAbort.reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	if (signal.aborted) abort();
	try {
		// Stop waiting even if the fetch implementation never settles on abort.
		return await Promise.race([response, onAbort.promise]);
	} finally {
		signal.removeEventListener("abort", abort);
	}
}

const NOT_CONNECTED: Record<string, string> = {
	no_repo_config:
		"No repository is connected to this tedi. An organization admin can connect one in the tedi's settings: the repository address and a read-only access token.",
	no_github_pat:
		"A repository address is set for this tedi but no access token is stored, so it cannot be read. An organization admin can add a read-only access token in the tedi's settings.",
	invalid_repo_url:
		"The repository address stored for this tedi is not valid. An organization admin can correct it in the tedi's settings.",
};

export function cleanPath(path: string): string {
	const trimmed = path.trim().replace(/^\/+|\/+$/g, "");
	const segments = trimmed.split("/");
	if (
		!trimmed ||
		trimmed.length > 500 ||
		segments.some((s) => s === "" || s === "." || s === "..")
	)
		throw new RepositoryReadError(
			"Pass a path inside the repository, such as apps/api/src/index.ts.",
		);
	return trimmed;
}

export function cleanRef(ref: string): string {
	if (
		!/^[A-Za-z0-9._/-]+$/.test(ref) ||
		ref.split("/").some((s) => s === "" || s === "." || s === "..")
	)
		throw new RepositoryReadError("That is not a valid branch, tag or commit.");
	return ref;
}

export const encodePath = (path: string) =>
	path.split("/").map(encodeURIComponent).join("/");

/** Read at most `maxBytes` of a response body as text. */
async function boundedText(
	response: Response,
	maxBytes: number,
	signal: AbortSignal,
): Promise<{ text: string; truncated: boolean }> {
	if (signal.aborted) throw timeoutError();
	const reader = response.body?.getReader();
	if (!reader) return { text: "", truncated: false };
	const cancel = () => void reader.cancel().catch(() => undefined);
	signal.addEventListener("abort", cancel, { once: true });
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			if (size + value.byteLength > maxBytes) {
				chunks.push(value.slice(0, maxBytes - size));
				size = maxBytes;
				truncated = true;
				cancel();
				break;
			}
			chunks.push(value);
			size += value.byteLength;
		}
	} catch (error) {
		throw signal.aborted ? timeoutError() : error;
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
	if (signal.aborted) throw timeoutError();
	const bytes = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { text: new TextDecoder().decode(bytes), truncated };
}

async function boundedJson(
	response: Response,
	signal: AbortSignal,
): Promise<unknown> {
	const { text, truncated } = await boundedText(response, JSON_BYTES, signal);
	if (truncated)
		throw new RepositoryReadLimitError(
			"The code host returned more than 2 MB of data. Try a narrower request.",
		);
	return JSON.parse(text);
}

export function createRepositoryReader(
	connection: () => Promise<RepositoryConnection>,
	send: typeof fetch,
) {
	async function connected(
		repository: string | undefined,
	): Promise<ConnectedRepository> {
		const auth = await connection();
		if (!auth.ok)
			throw new RepositoryReadError(
				NOT_CONNECTED[auth.error] ??
					"The repository connection of this tedi could not be read. Try again later.",
			);
		const name = `${auth.owner}/${auth.repo}`;
		if (
			repository &&
			repository
				.replace(/^https?:\/\/[^/]+\//i, "")
				.replace(/\.git$/i, "")
				.toLowerCase() !== name.toLowerCase()
		)
			throw new RepositoryReadError(
				`That repository is not connected to this tedi. The connected repository is ${name}.`,
			);
		return { ...auth, name };
	}

	async function get(
		auth: ConnectedRepository,
		path: string,
		options: { accept?: string; query?: Record<string, string> } = {},
	) {
		const url = new URL(`${CODE_HOST_API}${path}`);
		for (const [key, value] of Object.entries(options.query ?? {}))
			url.searchParams.set(key, value);
		const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
		let response: Response;
		try {
			response = await awaitResponse(
				send(url.toString(), {
					signal,
					method: "GET",
					// A redirect could carry the token to another host.
					redirect: "manual",
					headers: {
						Authorization: `Bearer ${auth.token}`,
						Accept: options.accept ?? "application/vnd.github+json",
						"X-GitHub-Api-Version": API_VERSION,
						"User-Agent": USER_AGENT,
					},
				}),
				signal,
			);
		} catch {
			if (signal.aborted) throw timeoutError();
			throw new RepositoryReadError(
				"The code host could not be reached. Try again later.",
			);
		}
		if (response.ok) {
			return {
				headers: response.headers,
				readText: (maxBytes: number) => boundedText(response, maxBytes, signal),
				readJson: () => boundedJson(response, signal),
			};
		}
		void response.body?.cancel().catch(() => undefined);
		const status = response.status;
		if (status >= 300 && status < 400)
			throw new RepositoryReadError(
				"The repository has moved. An organization admin needs to update the repository address in the tedi's settings.",
			);
		if (status === 404 || status === 409)
			throw new RepositoryReadError(
				"Not found in the connected repository. Check the path, branch or commit.",
			);
		if (status === 401)
			throw new RepositoryReadError(
				"The code host refused the stored access token. It may have expired; an organization admin can replace it in the tedi's settings.",
			);
		if (
			status === 429 ||
			(status === 403 &&
				(response.headers.get("Retry-After") !== null ||
					response.headers.get("x-ratelimit-remaining") === "0"))
		)
			throw new RepositoryReadError(
				"The code host is limiting requests right now. Wait a minute before reading again.",
			);
		if (status === 403)
			throw new RepositoryReadError(
				"The stored access token does not allow this read. An organization admin can give it read access to this repository's contents and CI results.",
			);
		if (status === 422)
			throw new RepositoryReadError(
				"The code host could not answer this request. Simplify the search words or check the commit id.",
			);
		throw new RepositoryReadError(
			`The code host answered with an error (HTTP ${status}). Try again later.`,
		);
	}

	const repoPath = (auth: ConnectedRepository) =>
		`/repos/${encodeURIComponent(auth.owner)}/${encodeURIComponent(auth.repo)}`;

	async function resolveSha(
		auth: ConnectedRepository,
		ref: string,
	): Promise<string> {
		const response = await get(
			auth,
			`${repoPath(auth)}/commits/${encodePath(cleanRef(ref))}`,
			{ accept: "application/vnd.github.sha" },
		);
		const sha = (await response.readText(100)).text.trim();
		if (!/^[0-9a-f]{40}$/.test(sha))
			throw new RepositoryReadError("The commit could not be resolved.");
		return sha;
	}

	return { connected, get, repoPath, resolveSha };
}

export type RepositoryReader = ReturnType<typeof createRepositoryReader>;

export const repositoryReadFailure = (error: unknown) => ({
	kind: "repository_error" as const,
	message:
		error instanceof RepositoryReadError
			? error.message
			: "The repository could not be read. Try again later.",
});
