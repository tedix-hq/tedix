import {
	parseRepoCommitRevisionExpectation,
	type RepoCommitRevisionExpectation,
} from "@tedix/api-contract/schemas/repo-commit-write";
import { GH_API, isSha, type RepoBlobRef } from "./repo-api";
import {
	RepoNotFoundError,
	RepoSelectionTooLargeError,
	RepoStaleRevisionError,
	RepoTreeTruncatedError,
} from "./repo-errors";
import { decodeGhContent, ghFetch, ghFetchResponse } from "./repo-github-fetch";
import {
	encodePathish,
	encodeSegment,
	repoPathSelected,
	summarizeRepoSelection,
} from "./repo-selection";

interface LoadRepoTreeOptions {
	owner: string;
	repo: string;
	ref: string;
	token: string;
	paths?: string[];
}

interface ReadRepoBlobOptions {
	owner: string;
	repo: string;
	sha: string;
	token: string;
}

interface LoadRepoFilesOptions {
	owner: string;
	repo: string;
	ref: string;
	token: string;
	paths: string[];
	/** Refuse, before any blob fetch, a selection with more files. */
	maxFiles?: number;
	/** Refuse a selection whose blob bytes exceed this budget. */
	maxBytes?: number;
	/**
	 * Receive each file as it is downloaded. When set, file contents are not
	 * retained in the result, so at most the in-flight blobs are held in memory.
	 */
	onFile?: (file: { path: string; content: string }) => Promise<void>;
	/** Persist raw bytes with backpressure, without decoding or buffering a blob. */
	onFileStream?: (file: {
		path: string;
		content: ReadableStream<Uint8Array>;
	}) => Promise<void>;
}

/** Result from `resolvePathsViaContents`. */
export interface ResolvePathsResult {
	blobs: RepoBlobRef[];
	/** Paths that returned a directory listing (JSON array) — not expanded. */
	skippedDirectories: string[];
}

/** Resolve explicit paths via the Contents API (fallback for truncated trees). */
export async function resolvePathsViaContents({
	owner,
	repo,
	ref,
	token,
	paths,
}: Required<LoadRepoTreeOptions>): Promise<ResolvePathsResult> {
	interface ContentsFile {
		type: string;
		path: string;
		sha: string;
		size: number;
	}

	const blobs: RepoBlobRef[] = [];
	const skippedDirectories: string[] = [];

	await Promise.all(
		paths.map(async (path) => {
			// Normalize: strip trailing slash(es) before encoding so "src/" → "src".
			// This prevents encodePathish from rejecting the empty trailing segment.
			// The normalised path is also what we report in skippedDirectories.
			const normPath = path.replace(/\/+$/, "");
			const url = `${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/contents/${encodePathish(normPath)}?ref=${encodePathish(ref)}`;
			let item: ContentsFile | ContentsFile[];
			try {
				item = await ghFetch<ContentsFile | ContentsFile[]>(url, token);
			} catch (err) {
				if (err instanceof RepoNotFoundError) return; // path doesn't exist — skip
				throw err;
			}
			// GitHub returns a JSON array when the path resolves to a directory.
			// We do NOT recursively crawl directories here — skip and record them.
			if (Array.isArray(item)) {
				skippedDirectories.push(normPath);
				return;
			}
			if (item.type === "file") {
				blobs.push({ path: item.path, sha: item.sha, size: item.size });
			}
		}),
	);

	return { blobs, skippedDirectories };
}

/**
 * Fetch and decode a single git blob by SHA.
 * GitHub returns base64-encoded content with newline wrapping.
 */
export async function readRepoBlob({
	owner,
	repo,
	sha,
	token,
}: ReadRepoBlobOptions): Promise<string> {
	const url = `${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/blobs/${encodeSegment(sha)}`;

	interface BlobResponse {
		content: string;
		encoding: string;
	}

	let data: BlobResponse;
	try {
		data = await ghFetch<BlobResponse>(url, token);
	} catch (err) {
		if (err instanceof RepoNotFoundError) {
			throw new RepoNotFoundError(owner, repo);
		}
		throw err;
	}

	return decodeGhContent(data.content, data.encoding);
}

/** Result from `loadRepoFilesResult`. */
export interface LoadRepoFilesResult {
	/** Loaded contents; empty when either file callback is supplied. */
	files: Array<{ path: string; content: string }>;
	/** Every delivered file with its stored byte length. */
	loaded: Array<{ path: string; bytes: number }>;
	/** Directory paths that were skipped (truncated-tree Contents API fallback). */
	skippedDirectories: string[];
}

/**
 * Convenience: load the tree for `paths`, then fetch all matching blobs with
 * bounded concurrency (~6 in-flight at a time).
 *
 * The selection is measured from tree metadata first: with `maxFiles` or
 * `maxBytes`, an over-broad selection is refused before any blob is fetched,
 * and downloaded bytes are re-checked as they arrive. With `onFile`, contents
 * are handed off one by one instead of accumulated. Both matter in a Durable
 * Object: a broad selector such as `packages` on a large monorepo selects
 * hundreds of megabytes, which exhausts the isolate if buffered. `onFileStream`
 * instead passes raw response chunks to durable storage, one blob at a time.
 *
 * Returns both the loaded files and any directory paths that were skipped
 * (only possible when the tree is truncated and a path resolves to a directory).
 *
 * Phase 2 note: for `repo_commit`, the inverse is create-blob per file → then
 * create-tree → commit → ref. The same concurrency cap (6) avoids GitHub's
 * secondary rate limit on burst POST operations.
 */
export async function loadRepoFilesResult({
	owner,
	repo,
	ref,
	token,
	paths,
	maxFiles,
	maxBytes,
	onFile,
	onFileStream,
}: LoadRepoFilesOptions): Promise<LoadRepoFilesResult> {
	// For truncated trees we need skippedDirectories; go through the lower-level
	// resolvePathsViaContents directly. For non-truncated trees, skippedDirectories
	// is always empty (the tree API only returns blobs/trees, never raw directory arrays).
	const url = `${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/trees/${encodePathish(ref)}?recursive=1`;

	interface TreeResponse {
		truncated: boolean;
		tree: Array<{
			path?: string;
			type: string;
			sha: string;
			size?: number;
		}>;
	}

	let blobs: RepoBlobRef[];
	let skippedDirectories: string[] = [];
	{
		// Scoped so the parsed tree (megabytes on a large monorepo) is released
		// before blob downloads start.
		let data: TreeResponse;
		try {
			data = await ghFetch<TreeResponse>(url, token);
		} catch (err) {
			if (err instanceof RepoNotFoundError) {
				throw new RepoNotFoundError(owner, repo);
			}
			throw err;
		}

		if (data.truncated) {
			if (!paths || paths.length === 0) {
				throw new RepoTreeTruncatedError(owner, repo, ref);
			}
			const resolved = await resolvePathsViaContents({
				owner,
				repo,
				ref,
				token,
				paths,
			});
			blobs = resolved.blobs;
			skippedDirectories = resolved.skippedDirectories;
		} else {
			blobs = [];
			for (const e of data.tree) {
				if (e.type !== "blob" || typeof e.path !== "string") continue;
				if (
					paths &&
					paths.length > 0 &&
					!paths.some((selector) => repoPathSelected(e.path!, selector))
				)
					continue;
				blobs.push({ path: e.path, sha: e.sha, size: e.size ?? 0 });
			}
		}
	}

	const limits = { maxFiles, maxBytes };
	const declaredBytes = blobs.reduce((sum, blob) => sum + blob.size, 0);
	if (maxFiles !== undefined && blobs.length > maxFiles) {
		throw new RepoSelectionTooLargeError(
			"file_count",
			summarizeRepoSelection(blobs, paths ?? []),
			limits,
		);
	}
	if (maxBytes !== undefined && declaredBytes > maxBytes) {
		throw new RepoSelectionTooLargeError(
			"bytes",
			summarizeRepoSelection(blobs, paths ?? []),
			limits,
		);
	}

	const CONCURRENCY = 6;
	const encoder = new TextEncoder();
	const files: Array<{ path: string; content: string }> = [];
	const loaded: Array<{ path: string; bytes: number }> = [];
	const queue = [...blobs];
	let loadedBytes = 0;
	let failure: unknown = null;

	async function worker() {
		while (queue.length > 0 && failure === null) {
			const blob = queue.shift();
			if (!blob) break;
			try {
				if (onFileStream) {
					const url = `${GH_API}/repos/${encodeSegment(owner)}/${encodeSegment(repo)}/git/blobs/${encodeSegment(blob.sha)}`;
					const response = await ghFetchResponse(
						url,
						token,
						"application/vnd.github.raw+json",
					);
					if (!response.body) throw new Error("Missing repository blob body");
					let bytes = 0;
					let complete = false;
					const content = response.body.pipeThrough(
						new TransformStream<Uint8Array, Uint8Array>({
							transform(chunk, controller) {
								bytes += chunk.byteLength;
								loadedBytes += chunk.byteLength;
								if (maxBytes !== undefined && loadedBytes > maxBytes) {
									throw new RepoSelectionTooLargeError(
										"bytes",
										{
											...summarizeRepoSelection(blobs, paths),
											totalBytes: Math.max(loadedBytes, declaredBytes),
										},
										limits,
									);
								}
								controller.enqueue(chunk);
							},
							flush() {
								complete = true;
							},
						}),
					);
					try {
						await onFileStream({ path: blob.path, content });
						if (!complete)
							throw new Error("Repository blob was not fully stored");
					} finally {
						if (!content.locked) await content.cancel().catch(() => {});
					}
					loaded.push({ path: blob.path, bytes });
					continue;
				}
				const content = await readRepoBlob({
					owner,
					repo,
					sha: blob.sha,
					token,
				});
				if (failure !== null) return;
				const bytes = encoder.encode(content).byteLength;
				loadedBytes += bytes;
				// Declared sizes come from GitHub metadata; never trust them past
				// the budget once real bytes arrive.
				if (maxBytes !== undefined && loadedBytes > maxBytes) {
					const summary = summarizeRepoSelection(blobs, paths ?? []);
					throw new RepoSelectionTooLargeError(
						"bytes",
						{ ...summary, totalBytes: Math.max(loadedBytes, declaredBytes) },
						limits,
					);
				}
				if (onFile) await onFile({ path: blob.path, content });
				else files.push({ path: blob.path, content });
				loaded.push({ path: blob.path, bytes });
			} catch (err) {
				failure ??= err;
				return;
			}
		}
	}

	await Promise.all(
		Array.from(
			{ length: onFileStream ? 1 : Math.min(CONCURRENCY, blobs.length || 1) },
			worker,
		),
	);
	if (failure !== null) throw failure;

	return { files, loaded, skippedDirectories };
}

/** Snapshot refs without creating any Git object or publishing a branch. */
export async function readRepoRevisionExpectation(
	input: {
		owner: string;
		repo: string;
		baseRef: string;
		branch: string;
		token: string;
	},
	reviewedBaseSha?: string,
): Promise<RepoCommitRevisionExpectation> {
	const prefix = `${GH_API}/repos/${encodeSegment(input.owner)}/${encodeSegment(input.repo)}`;
	const base = isSha(input.baseRef)
		? await ghFetch<{ sha: string }>(
				`${prefix}/git/commits/${input.baseRef}`,
				input.token,
			)
		: await ghFetch<{ object: { sha: string } }>(
				`${prefix}/git/ref/heads/${encodePathish(input.baseRef)}`,
				input.token,
			);
	const baseSha = "object" in base ? base.object.sha : base.sha;
	if (reviewedBaseSha !== undefined && baseSha !== reviewedBaseSha)
		throw new RepoStaleRevisionError();
	let targetSha: string | null;
	if (!isSha(input.baseRef) && input.baseRef === input.branch)
		targetSha = baseSha;
	else {
		try {
			const target = await ghFetch<{ object: { sha: string } }>(
				`${prefix}/git/ref/heads/${encodePathish(input.branch)}`,
				input.token,
			);
			targetSha = target.object.sha;
		} catch (error) {
			if (!(error instanceof RepoNotFoundError)) throw error;
			targetSha = null;
		}
	}
	const expectation = parseRepoCommitRevisionExpectation({
		baseSha,
		targetSha,
	});
	if (!expectation) throw new Error("Invalid repository revision response");
	return expectation;
}

export async function assertRepoRevisions(
	input: Parameters<typeof readRepoRevisionExpectation>[0],
	expected: RepoCommitRevisionExpectation,
) {
	const actual = await readRepoRevisionExpectation(input);
	if (
		actual.baseSha !== expected.baseSha ||
		actual.targetSha !== expected.targetSha
	)
		throw new RepoStaleRevisionError();
}
