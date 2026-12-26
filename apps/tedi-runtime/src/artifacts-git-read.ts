import { errorMessage } from "@tedix/worker-kit/error-message";
import git, { type HttpClient } from "isomorphic-git";
import {
	artifactsRepoNameForTediId,
	isArtifactsErrorCode,
	TEDIX_ARTIFACTS_WRITE_TOKEN_TTL_SECONDS,
} from "./artifacts-contract";
import {
	type ArtifactsAssertReady,
	createArtifactsGitHttp,
} from "./artifacts-git-http";
import {
	artifactsRemoteUrl,
	cloneArtifactsRepo,
	cloneOrInitialize,
	type RepoToken,
} from "./artifacts-git-repo";
import { MemoryFS } from "./memory-fs";

export interface ArtifactsRepoFileReadResult {
	path: string;
	content: string | null;
	fileFound: boolean;
	error?: string;
}

export interface ArtifactsRepoFilesReadResult {
	repoFound: boolean;
	cloneOk: boolean;
	error?: string;
	files: ArtifactsRepoFileReadResult[];
}

export interface ArtifactsRepoFileListResult {
	repoFound: boolean;
	cloneOk: boolean;
	error?: string;
	files: string[];
}

async function getReadyExistingRepoToken(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
	assertReady: ArtifactsAssertReady,
): Promise<RepoToken | null> {
	const name = artifactsRepoNameForTediId(tediId);
	await assertReady();
	let handle: ArtifactsRepo;
	try {
		handle = await artifacts.get(name);
	} catch (error) {
		if (isArtifactsErrorCode(error, "NOT_FOUND")) return null;
		throw error;
	}
	using repo = handle;
	await assertReady();
	const token = await repo.createToken(
		"read",
		TEDIX_ARTIFACTS_WRITE_TOKEN_TTL_SECONDS,
	);
	return {
		remote: artifactsRemoteUrl(accountId, namespace, name),
		tokenSecret: token.plaintext.split("?expires=")[0] ?? "",
	};
}

async function getExistingRepoToken(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
): Promise<RepoToken | null> {
	const name = artifactsRepoNameForTediId(tediId);
	const remote = artifactsRemoteUrl(accountId, namespace, name);
	const tokenSecretFrom = (plaintext: string): string =>
		plaintext.split("?expires=")[0] ?? "";

	try {
		using repo = await artifacts.get(name);
		const token = await repo.createToken(
			"read",
			TEDIX_ARTIFACTS_WRITE_TOKEN_TTL_SECONDS,
		);
		return { remote, tokenSecret: tokenSecretFrom(token.plaintext) };
	} catch (err) {
		if (isArtifactsErrorCode(err, "NOT_FOUND")) return null;
		throw err;
	}
}

/**
 * Read a single file from the latest commit on `main`. Used by debug/probe
 * paths to verify a write landed. Returns null if the repo or file is missing.
 */
export async function readFileFromRepo(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
	_slug: string,
	path: string,
	assertReady: ArtifactsAssertReady,
): Promise<string | null> {
	const token = await getReadyExistingRepoToken(
		artifacts,
		accountId,
		namespace,
		tediId,
		assertReady,
	);
	if (!token) return null;
	const fs = new MemoryFS(),
		dir = "/workspace";
	const http = createArtifactsGitHttp(assertReady),
		onAuth = () => ({ username: "x", password: token.tokenSecret });
	if (!(await cloneOrInitialize(fs, dir, token.remote, onAuth, http)))
		return null;
	try {
		return (await fs.promises.readFile(`${dir}/${path}`, "utf8")) as string;
	} catch (error) {
		if ((error as { code?: string }).code === "ENOENT") return null;
		throw error;
	}
}

export async function readFileFromExistingRepo(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
	path: string,
): Promise<string | null> {
	const result = await readFilesFromExistingRepoWithStatus(
		artifacts,
		accountId,
		namespace,
		tediId,
		[path],
	);
	return result.files[0]?.content ?? null;
}

export async function readFilesFromExistingRepoWithStatus(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
	paths: string[],
): Promise<ArtifactsRepoFilesReadResult> {
	const token = await getExistingRepoToken(
		artifacts,
		accountId,
		namespace,
		tediId,
	);
	if (!token) {
		return {
			repoFound: false,
			cloneOk: false,
			files: paths.map((path) => ({
				path,
				content: null,
				fileFound: false,
			})),
		};
	}
	return readFilesWithTokenWithStatus(token, paths);
}

/** A repository whose newest version is too large to hold in memory. */
export class RepositoryTooLargeError extends Error {
	override name = "RepositoryTooLargeError";
}

/** Ends a download that would fill the memory all agents here share. */
function limitedHttp(http: HttpClient, maxBytes: number): HttpClient {
	return {
		request: async (options) => {
			const response = await http.request(options);
			const { body } = response;
			async function* received() {
				let bytes = 0;
				for await (const part of body ?? []) {
					bytes += part.byteLength;
					if (bytes > maxBytes) throw new RepositoryTooLargeError();
					yield part;
				}
			}
			return { ...response, body: received() };
		},
	};
}

/** Every file of the newest version; none when nothing was pushed yet. */
export async function readAllFilesFromExistingRepo(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
	maxBytes: number,
): Promise<{ path: string; content: string }[]> {
	const token = await getExistingRepoToken(
		artifacts,
		accountId,
		namespace,
		tediId,
	);
	if (!token) return [];
	const fs = new MemoryFS();
	const dir = "/workspace";
	const pushed = await cloneOrInitialize(
		fs,
		dir,
		token.remote,
		() => ({ username: "x", password: token.tokenSecret }),
		limitedHttp(createArtifactsGitHttp(), maxBytes),
	);
	if (!pushed) return [];
	const files: { path: string; content: string }[] = [];
	for (const path of await git.listFiles({ fs, dir }))
		files.push({
			path,
			content: (await fs.promises.readFile(`${dir}/${path}`, "utf8")) as string,
		});
	return files;
}

export async function listFilesFromExistingRepoWithStatus(
	artifacts: Artifacts,
	accountId: string,
	namespace: string,
	tediId: string,
): Promise<ArtifactsRepoFileListResult> {
	const token = await getExistingRepoToken(
		artifacts,
		accountId,
		namespace,
		tediId,
	);
	if (!token) {
		return {
			repoFound: false,
			cloneOk: false,
			files: [],
		};
	}
	return listFilesWithTokenWithStatus(token);
}

async function readFilesWithTokenWithStatus(
	token: RepoToken,
	paths: string[],
): Promise<ArtifactsRepoFilesReadResult> {
	const fs = new MemoryFS();
	const dir = "/workspace";
	const onAuth = () => ({ username: "x", password: token.tokenSecret });
	try {
		await cloneArtifactsRepo(
			fs,
			dir,
			token.remote,
			onAuth,
			createArtifactsGitHttp(),
		);
	} catch (err) {
		const message = `clone_failed: ${errorMessage(err)}`;
		return {
			repoFound: true,
			cloneOk: false,
			error: message,
			files: paths.map((path) => ({
				path,
				content: null,
				fileFound: false,
				error: message,
			})),
		};
	}

	const files: ArtifactsRepoFileReadResult[] = [];
	for (const path of paths) {
		try {
			const data = (await fs.promises.readFile(
				`${dir}/${path}`,
				"utf8",
			)) as string;
			files.push({ path, content: data, fileFound: true });
		} catch {
			files.push({ path, content: null, fileFound: false });
		}
	}
	return { repoFound: true, cloneOk: true, files };
}

async function listFilesWithTokenWithStatus(
	token: RepoToken,
): Promise<ArtifactsRepoFileListResult> {
	const fs = new MemoryFS();
	const dir = "/workspace";
	const onAuth = () => ({ username: "x", password: token.tokenSecret });
	try {
		await cloneArtifactsRepo(
			fs,
			dir,
			token.remote,
			onAuth,
			createArtifactsGitHttp(),
		);
	} catch (err) {
		return {
			repoFound: true,
			cloneOk: false,
			error: `clone_failed: ${errorMessage(err)}`,
			files: [],
		};
	}
	try {
		const files = await git.listFiles({ fs, dir });
		return { repoFound: true, cloneOk: true, files: files.sort() };
	} catch (err) {
		return {
			repoFound: true,
			cloneOk: true,
			error: `list_failed: ${errorMessage(err)}`,
			files: [],
		};
	}
}
