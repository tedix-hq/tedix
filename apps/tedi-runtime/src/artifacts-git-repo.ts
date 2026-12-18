import git, { type HttpClient } from "isomorphic-git";
import { TEDIX_ARTIFACTS_DEFAULT_BRANCH } from "./artifacts-contract";
import type { MemoryFS } from "./memory-fs";

export interface RepoToken {
	remote: string;
	tokenSecret: string;
}

/**
 * Deterministic remote URL for an Artifacts repo, per the public Git protocol
 * contract: `https://<ACCOUNT_ID>.artifacts.cloudflare.net/git/<namespace>/<repo>.git`
 * (see https://developers.cloudflare.com/artifacts/api/git-protocol/).
 *
 * We compute this locally instead of reading `repo.remote` from the binding
 * handle because `ArtifactsRepo.remote` is exposed as an RPC-getter that
 * raises `RPC receiver does not implement the method "remote"` when accessed
 * directly. Only the plain-object results from `create()`/`import()`/`fork()`
 * expose `remote` as a real string. The URL shape itself is contract.
 */
export function artifactsRemoteUrl(
	accountId: string,
	namespace: string,
	repoName: string,
): string {
	return `https://${accountId}.artifacts.cloudflare.net/git/${namespace}/${repoName}.git`;
}

export async function cloneArtifactsRepo(
	fs: MemoryFS,
	dir: string,
	remote: string,
	onAuth: () => { username: string; password: string },
	http: HttpClient,
): Promise<void> {
	await git.clone({
		fs,
		http,
		dir,
		url: remote,
		ref: TEDIX_ARTIFACTS_DEFAULT_BRANCH,
		singleBranch: true,
		depth: 1,
		onAuth,
	});
}

/** Initialize locally only if the remote successfully advertises no refs. */
export async function cloneOrInitialize(
	fs: MemoryFS,
	dir: string,
	remote: string,
	onAuth: () => { username: string; password: string },
	http: HttpClient,
): Promise<boolean> {
	const refs = await git.listServerRefs({ http, url: remote, onAuth });
	if (refs.length === 0) {
		await fs.promises.mkdir(dir, { recursive: true });
		await git.init({ fs, dir, defaultBranch: TEDIX_ARTIFACTS_DEFAULT_BRANCH });
		return false;
	}
	await cloneArtifactsRepo(fs, dir, remote, onAuth, http);
	return true;
}
