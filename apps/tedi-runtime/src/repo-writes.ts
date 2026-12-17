import type { RepoCommitRevisionExpectation } from "@tedix/api-contract/schemas/repo-commit-write";
import { GH_API, isSha } from "./repo-api";
import {
	RepoAuthError,
	RepoNotFoundError,
	RepoRateLimitError,
	RepoSecondaryRateLimitError,
	RepoStaleRevisionError,
	RepoUnsafeRefError,
} from "./repo-errors";
import {
	GH_REQUEST_TIMEOUT_MS,
	ghFetch,
	ghHeaders,
	toRepoTimeout,
} from "./repo-github-fetch";
import { assertRepoRevisions } from "./repo-reads";
import { encodePathish, encodeSegment } from "./repo-selection";

interface CommitRepoChangesParams {
	owner: string;
	repo: string;
	/** Branch name or 40-char hex SHA to base the commit on. */
	baseRef: string;
	/** Target branch to create or fast-forward. */
	branch: string;
	message: string;
	/** null content = delete that path. */
	changes: { path: string; content: string | null }[];
	token: string;
	revisionExpectation?: RepoCommitRevisionExpectation;
}

interface OpenPullRequestParams {
	owner: string;
	repo: string;
	/** Source branch name. */
	head: string;
	/** Target branch (e.g. "main"). */
	base: string;
	title: string;
	body: string;
	token: string;
}

/** POST/PATCH with JSON body; reuses the same error-handling as ghFetch. */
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

/**
 * Commit file changes to a GitHub repo via the Git data API — no git binary.
 *
 * Flow: resolve baseRef → get base commit → create blobs (bounded ~6 concurrency)
 * → create tree → create commit → create or fast-forward branch ref.
 */
export async function commitRepoChanges({
	owner,
	repo,
	baseRef,
	branch,
	message,
	changes,
	token,
	revisionExpectation,
}: CommitRepoChangesParams): Promise<{ commitSha: string; branchRef: string }> {
	// Defense-in-depth: reject any change whose path is empty, starts with '/',
	// or has any dot-segment component ("" / "." / ".."). Layer 1 (do.ts
	// repoCommitProposeTool) enforces this before readFile; this layer ensures a
	// future caller that skips layer 1 cannot commit an escaped path.
	for (const change of changes) {
		const segs = change.path.split("/");
		if (
			change.path === "" ||
			change.path.startsWith("/") ||
			segs.some((seg) => seg === "" || seg === "." || seg === "..")
		) {
			throw new RepoUnsafeRefError(change.path);
		}
	}

	// 1. Resolve baseRef → commit SHA
	let baseCommitSha: string;
	const revisionInput = { owner, repo, baseRef, branch, token };
	if (revisionExpectation) {
		await assertRepoRevisions(revisionInput, revisionExpectation);
		baseCommitSha = revisionExpectation.baseSha;
	} else if (isSha(baseRef)) {
		baseCommitSha = baseRef;
	} else {
		interface RefResponse {
			object: { sha: string };
		}
		const refData = await ghFetch<RefResponse>(
			`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/ref/heads/${encodePathish(baseRef)}`,
			token,
		);
		baseCommitSha = refData.object.sha;
	}

	// 2. Get the base commit → tree SHA
	interface CommitResponse {
		tree: { sha: string };
	}
	const commitData = await ghFetch<CommitResponse>(
		`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/commits/${encodeSegment(baseCommitSha)}`,
		token,
	);
	const baseTreeSha = commitData.tree.sha;

	// 3. Create blobs for non-null changes with bounded concurrency (~6 in-flight)
	const CONCURRENCY = 6;
	const blobShas = new Map<string, string>(); // path → blob sha
	const nonNullChanges = changes.filter((c) => c.content !== null) as {
		path: string;
		content: string;
	}[];

	const blobQueue = [...nonNullChanges];

	async function blobWorker() {
		while (blobQueue.length > 0) {
			const change = blobQueue.shift();
			if (!change) break;
			interface BlobCreateResponse {
				sha: string;
			}
			const blobData = await ghWrite<BlobCreateResponse>(
				`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/blobs`,
				"POST",
				{
					content: utf8ToBase64(change.content),
					encoding: "base64",
				},
				token,
			);
			blobShas.set(change.path, blobData.sha);
		}
	}

	await Promise.all(
		Array.from(
			{ length: Math.min(CONCURRENCY, nonNullChanges.length || 1) },
			blobWorker,
		),
	);

	// 4. Create a new tree
	const treeEntries = changes.map((c) => {
		if (c.content === null) {
			// Deletion: sha: null signals GitHub to remove the path
			return {
				path: c.path,
				mode: "100644" as const,
				type: "blob" as const,
				sha: null,
			};
		}
		return {
			path: c.path,
			mode: "100644" as const,
			type: "blob" as const,
			sha: blobShas.get(c.path)!,
		};
	});

	interface TreeCreateResponse {
		sha: string;
	}
	const treeData = await ghWrite<TreeCreateResponse>(
		`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/trees`,
		"POST",
		{ base_tree: baseTreeSha, tree: treeEntries },
		token,
	);
	const newTreeSha = treeData.sha;
	if (
		revisionExpectation &&
		newTreeSha !== revisionExpectation.exactTreeValidation?.resultTreeSha
	) {
		throw new RepoStaleRevisionError();
	}

	// 5. Create the commit
	interface CommitCreateResponse {
		sha: string;
	}
	const newCommitData = await ghWrite<CommitCreateResponse>(
		`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/commits`,
		"POST",
		{ message, tree: newTreeSha, parents: [baseCommitSha] },
		token,
	);
	const newCommitSha = newCommitData.sha;

	if (revisionExpectation) {
		await assertRepoRevisions(revisionInput, revisionExpectation);
		try {
			const metadata = await ghFetch<{ node_id: string }>(
				`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}`,
				token,
			);
			if (typeof metadata.node_id !== "string" || !metadata.node_id)
				throw new Error(
					"Repository identity unavailable for atomic publication",
				);
			// beforeOid compares the target atomically, including absence. Keep the
			// prepared commit's approved source parent and never fall back to REST refs.
			const result = await ghWrite<{
				errors?: unknown[];
				data?: { updateRefs?: { clientMutationId?: string } | null } | null;
			}>(
				`${GH_API}/graphql`,
				"POST",
				{
					query:
						"mutation PublishReviewedCommit($input: UpdateRefsInput!) { updateRefs(input: $input) { clientMutationId } }",
					variables: {
						input: {
							repositoryId: metadata.node_id,
							clientMutationId: newCommitSha,
							refUpdates: [
								{
									name: `refs/heads/${branch}`,
									beforeOid: revisionExpectation.targetSha ?? "0".repeat(40),
									afterOid: newCommitSha,
									force: false,
								},
							],
						},
					},
				},
				token,
			);
			if (
				result.errors?.length ||
				result.data?.updateRefs?.clientMutationId !== newCommitSha
			)
				throw new Error(
					"GitHub atomic reference update rejected; verify GraphQL write permissions and repository policy",
				);
		} catch (error) {
			// A lost acknowledgement can follow a successful atomic write. Reconcile
			// only our exact prepared object; never retry or replace a competing head.
			let actualTargetSha: string | null = null;
			try {
				const actual = await ghFetch<{ object: { sha: string } }>(
					`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/ref/heads/${encodePathish(branch)}`,
					token,
				);
				actualTargetSha = actual.object.sha;
			} catch {
				// An unavailable read cannot prove publication; preserve refusal below.
			}
			if (actualTargetSha === newCommitSha)
				return { commitSha: newCommitSha, branchRef: `refs/heads/${branch}` };
			await assertRepoRevisions(revisionInput, revisionExpectation);
			throw error;
		}
		return { commitSha: newCommitSha, branchRef: `refs/heads/${branch}` };
	}

	// 6. Create or fast-forward the branch ref
	// Try POST first; if the ref already exists (422), fall through to PATCH.
	interface RefCreateResponse {
		sha?: string;
		message?: string;
	}
	const postResult = await ghWrite<RefCreateResponse>(
		`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/refs`,
		"POST",
		{ ref: `refs/heads/${branch}`, sha: newCommitSha },
		token,
		true, // allow 422
	);

	if (
		postResult.message?.includes("Reference already exists") ||
		"sha" in postResult === false
	) {
		// Branch exists — fast-forward it
		await ghWrite(
			`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/refs/heads/${encodePathish(branch)}`,
			"PATCH",
			{ sha: newCommitSha, force: false },
			token,
		);
	}

	return { commitSha: newCommitSha, branchRef: `refs/heads/${branch}` };
}

/**
 * Open a pull request for a branch that has already been pushed.
 */
export async function openPullRequest({
	owner,
	repo,
	head,
	base,
	title,
	body,
	token,
}: OpenPullRequestParams): Promise<{ url: string; number: number }> {
	interface PullsCreateResponse {
		html_url: string;
		number: number;
	}
	const data = await ghWrite<PullsCreateResponse>(
		`${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/pulls`,
		"POST",
		{ head, base, title, body },
		token,
	);
	return { url: data.html_url, number: data.number };
}
