/**
 * Cloudflare Artifacts Git writes for the Agent runtime.
 *
 * Agent-runtime tedis sync workspace text (daily logs, MEMORY.md, dreams,
 * skills) to a per-tedi Artifacts repo with `isomorphic-git` + an in-memory FS
 * from the Worker.
 *
 * The repository RPC stub is needed only to mint a token. Release it before
 * writing files over HTTPS Git with that token.
 *
 * Repo identity is name = tediId, namespace `tedix-prod` in the binding.
 *
 * Concurrency: the AgentTediDO holds a process-local mutex around the
 * flush path, so two concurrent commits from the same DO cannot race. Two
 * different sources could still race; in that case the loser's push is
 * rejected as non-fast-forward and we surface the error. Today only one source
 * writes per tedi: the Agent-runtime DO.
 */

import git, { type PushResult } from "isomorphic-git";
import {
	artifactsRepoDescriptionForTediSlug,
	artifactsRepoNameForTediId,
	type DailyLogArtifactFileWrite,
	isArtifactsErrorCode,
	TEDIX_ARTIFACTS_DEFAULT_BRANCH,
	TEDIX_ARTIFACTS_WRITE_TOKEN_TTL_SECONDS,
} from "./artifacts-contract";
import {
	type ArtifactsAssertReady,
	createArtifactsGitHttp,
} from "./artifacts-git-http";
import {
	artifactsRemoteUrl,
	cloneOrInitialize,
	type RepoToken,
} from "./artifacts-git-repo";
import { MemoryFS } from "./memory-fs";

export interface ArtifactsPushReceipt {
	commitOid: string;
	pushedRefs: PushResult["refs"];
	acknowledgedRef: "refs/heads/main";
	fileCount: number;
}

function pushReceipt(
	commitOid: string,
	result: PushResult,
	fileCount: number,
): ArtifactsPushReceipt {
	const acknowledgedRef = "refs/heads/main" as const;
	if (
		!/^[a-f0-9]{40}$/.test(commitOid) ||
		result.ok !== true ||
		result.refs[acknowledgedRef]?.ok !== true
	)
		throw new Error("Artifacts push has no acknowledged main commit");
	return { commitOid, pushedRefs: result.refs, acknowledgedRef, fileCount };
}
function assertUniquePaths(files: readonly { path: string }[]): void {
	if (new Set(files.map((file) => file.path)).size !== files.length)
		throw new Error("Artifacts write contains duplicate file paths");
}

/**
 * Get-or-create the per-tedi repo and mint a short-lived write token.
 *
 * Lazy on first-need: we attempt `get(name)` first, and only call `create()`
 * on NOT_FOUND. This means an isolate tedi's repo is provisioned on the first
 * daily-log flush, not at DO init — same as the runtime path which creates
 * the repo when the gateway boots and `buildArtifactsSecretEnvVars()` runs.
 *
 * Token rotation is per-flush (≤5 min cadence today), well within the 1h TTL.
 * We don't cache tokens across flushes — minting is cheap and the staleness
 * surface is smaller this way.
 */
async function getOrCreateRepoToken(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
	slug: string,
	assertReady: ArtifactsAssertReady,
): Promise<RepoToken> {
	const name = artifactsRepoNameForTediId(tediId);
	const remote = artifactsRemoteUrl(accountId, namespace, name);

	const tokenSecretFrom = (plaintext: string): string =>
		plaintext.split("?expires=")[0] ?? "";

	const existingWriteToken = async () => {
		await assertReady();
		using repo = await artifacts.get(name);
		await assertReady();
		const token = await repo.createToken(
			"write",
			TEDIX_ARTIFACTS_WRITE_TOKEN_TTL_SECONDS,
		);
		return { remote, tokenSecret: tokenSecretFrom(token.plaintext) };
	};

	try {
		return await existingWriteToken();
	} catch (err) {
		if (!isArtifactsErrorCode(err, "NOT_FOUND")) throw err;
	}

	try {
		await assertReady();
		const created = await artifacts.create(name, {
			description: artifactsRepoDescriptionForTediSlug(slug),
			readOnly: false,
			setDefaultBranch: TEDIX_ARTIFACTS_DEFAULT_BRANCH,
		});
		// `create()` returns a plain Result object; created.token is a real string.
		return { remote, tokenSecret: tokenSecretFrom(created.token) };
	} catch (err) {
		// Racing creates land on ALREADY_EXISTS — retry the get path.
		if (!isArtifactsErrorCode(err, "ALREADY_EXISTS")) throw err;
		return existingWriteToken();
	}
}

export interface CommitDailyLogsArgs {
	assertReady: ArtifactsAssertReady;
	artifacts: Artifacts;
	/** Cloudflare account ID — used to construct the deterministic remote URL. */
	accountId: string;
	/** Artifacts namespace, e.g. `tedix-prod`. Matches wrangler binding. */
	namespace: string;
	tediId: string;
	slug: string;
	/** One entry per date being updated this flush. */
	files: DailyLogArtifactFileWrite[];
	/** Commit message subject. */
	message: string;
}

/**
 * Clone the per-tedi repo into an in-memory FS, overwrite the daily-log files
 * with the caller-provided content, commit, and push back to `main`.
 *
 * Why overwrite instead of compute-the-diff here: the caller already merged
 * existing repo content and new entries before invoking us. This layer writes
 * the caller's exact bytes and returns the acknowledged original commit.
 *
 * Initialization requires a successful empty remote-ref advertisement.
 * Unknown clone failures reject the write; every push uses normal fast-forward checks.
 */
export async function commitDailyLogs(
	args: CommitDailyLogsArgs,
): Promise<ArtifactsPushReceipt> {
	assertUniquePaths(args.files);
	if (args.files.length === 0) throw new Error("Daily log commit has no files");
	const {
		artifacts,
		accountId,
		namespace,
		tediId,
		slug,
		files,
		message,
		assertReady,
	} = args;
	const { remote, tokenSecret } = await getOrCreateRepoToken(
		artifacts,
		accountId,
		namespace,
		tediId,
		slug,
		assertReady,
	);

	const http = createArtifactsGitHttp(assertReady);
	const fs = new MemoryFS();
	const dir = "/workspace";
	const onAuth = () => ({ username: "x", password: tokenSecret });

	await cloneOrInitialize(fs, dir, remote, onAuth, http);

	for (const file of files) {
		const fullPath = `${dir}/${file.path}`;
		const parentDir = fullPath.slice(0, fullPath.lastIndexOf("/"));
		if (parentDir && parentDir !== dir) {
			await fs.promises.mkdir(parentDir, { recursive: true });
		}
		await fs.promises.writeFile(fullPath, file.content);
		await git.add({ fs, dir, filepath: file.path });
	}

	const commitOid = await git.commit({
		fs,
		dir,
		message,
		author: {
			name: "isolate-do",
			email: `${slug}@tedix.tech`,
		},
	});

	// Push HEAD to the remote DEFAULT_BRANCH. Using `ref: "HEAD"` (instead of
	// `"main"`) handles both the cloned path (where iso-git checks out the
	// remote default but may not create a local `refs/heads/main` until first
	// commit) and the init path (where the local branch is `main` but only
	// after `init` writes HEAD). `remoteRef` pins the destination ref name.
	const pushResult = await git.push({
		fs,
		http,
		dir,
		url: remote,
		ref: "HEAD",
		remoteRef: `refs/heads/${TEDIX_ARTIFACTS_DEFAULT_BRANCH}`,
		force: false,
		onAuth,
	});

	return pushReceipt(commitOid, pushResult, files.length);
}

// ── Prefix-replacing snapshot commits (Artifacts-as-git-remote, Move 2) ────

/**
 * Pure diff plan for a prefix-scoped snapshot: which repo paths under
 * `prefix` must be git-removed because the new snapshot no longer carries
 * them. Paths outside the prefix (daily logs, MEMORY.md, ...) are never
 * touched — the snapshot subtree replaces only itself.
 */
export function planPrefixRemovals(
	existingRepoPaths: string[],
	nextRepoPaths: string[],
	prefix: string,
): string[] {
	const next = new Set(nextRepoPaths);
	return existingRepoPaths
		.filter((p) => p.startsWith(prefix) && !next.has(p))
		.sort();
}

export interface CommitPrefixSnapshotArgs {
	assertReady: ArtifactsAssertReady;
	artifacts: Artifacts;
	accountId: string;
	namespace: string;
	tediId: string;
	slug: string;
	/** Repo subtree this snapshot owns, e.g. `workspace/`. Must end with `/`. */
	prefix: string;
	/** Full next state of the subtree — repo-relative paths INSIDE the prefix. */
	files: { path: string; content: string }[];
	message: string;
}

/**
 * Snapshot-commit a subtree: clone (or init on an empty repo), remove the
 * prefix's stale paths, write the full next state, commit, push. Same
 * token/clone/push machinery as {@link commitDailyLogs}; deletions are the
 * one semantic it deliberately adds — a snapshot must not resurrect files
 * the workspace deleted. Callers serialize on the DO write mutex.
 */
export async function commitPrefixSnapshot(
	args: CommitPrefixSnapshotArgs,
): Promise<
	ArtifactsPushReceipt & {
		writtenCount: number;
		removedCount: number;
	}
> {
	assertUniquePaths(args.files);
	const {
		artifacts,
		accountId,
		namespace,
		tediId,
		slug,
		prefix,
		files,
		message,
		assertReady,
	} = args;
	if (!prefix.endsWith("/")) {
		throw new Error(`snapshot prefix must end with '/': ${prefix}`);
	}
	for (const file of files) {
		if (!file.path.startsWith(prefix)) {
			throw new Error(
				`snapshot file escapes its prefix (${prefix}): ${file.path}`,
			);
		}
	}
	const { remote, tokenSecret } = await getOrCreateRepoToken(
		artifacts,
		accountId,
		namespace,
		tediId,
		slug,
		assertReady,
	);

	const http = createArtifactsGitHttp(assertReady);
	const fs = new MemoryFS();
	const dir = "/workspace";
	const onAuth = () => ({ username: "x", password: tokenSecret });

	const cloned = await cloneOrInitialize(fs, dir, remote, onAuth, http);

	const existing = cloned ? await git.listFiles({ fs, dir }) : [];
	const removals = planPrefixRemovals(
		existing,
		files.map((f) => f.path),
		prefix,
	);
	for (const filepath of removals) {
		await git.remove({ fs, dir, filepath });
		try {
			await fs.promises.unlink(`${dir}/${filepath}`);
		} catch {
			// The index removal is what the commit reads; a missing loose file
			// (never checked out at depth 1 edge cases) is not an error.
		}
	}

	for (const file of files) {
		const fullPath = `${dir}/${file.path}`;
		const parentDir = fullPath.slice(0, fullPath.lastIndexOf("/"));
		if (parentDir && parentDir !== dir) {
			await fs.promises.mkdir(parentDir, { recursive: true });
		}
		await fs.promises.writeFile(fullPath, file.content);
		await git.add({ fs, dir, filepath: file.path });
	}

	const commitOid = await git.commit({
		fs,
		dir,
		message,
		author: { name: "isolate-do", email: `${slug}@tedix.tech` },
	});

	const pushResult = await git.push({
		fs,
		http,
		dir,
		url: remote,
		ref: "HEAD",
		remoteRef: `refs/heads/${TEDIX_ARTIFACTS_DEFAULT_BRANCH}`,
		force: false,
		onAuth,
	});

	return {
		...pushReceipt(commitOid, pushResult, files.length),
		writtenCount: files.length,
		removedCount: removals.length,
	};
}
