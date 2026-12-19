import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	getTediRuntimeEncryptedSecret,
	getTediRuntimeRepoConfig,
} from "@tedix/db/queries/tedi-runtime-bootstrap";
import type { RepoConfig } from "@tedix/db/schema/tedi-config";
import { decryptTediSecret } from "@tedix/db/utils/secrets-encryption";
import {
	RepoAuthError,
	RepoNotFoundError,
	RepoRateLimitError,
	RepoSecondaryRateLimitError,
	RepoTimeoutError,
	RepoSelectionTooLargeError,
	RepoTreeTruncatedError,
	RepoUnsafeRefError,
} from "./repo-errors";
import { loadRepoFilesResult } from "./repo-reads";
import { type RepoAuthDeps } from "./repo-auth";
import {
	REPO_LOAD_MAX_FILES,
	REPO_LOAD_MAX_TOTAL_BYTES,
} from "./repo-load-limits";
import { parseRepoUrl } from "./repo-url";
import { REPO_LOAD_WORKSPACE_PREFIX } from "./repo-workspace";

/** Map a repo-api error to a canonical code object. Never exposes err.message verbatim. */
export function mapRepoError(err: unknown): Record<string, unknown> {
	if (err instanceof RepoNotFoundError) {
		return { ok: false, error: "repo_not_found" };
	}
	if (err instanceof RepoAuthError) {
		return { ok: false, error: "github_auth_failed" };
	}
	if (err instanceof RepoRateLimitError) {
		return { ok: false, error: "rate_limited", resetAt: err.resetAt };
	}
	if (err instanceof RepoSecondaryRateLimitError) {
		return {
			ok: false,
			error: "secondary_rate_limited",
			retryAfter: err.retryAfter,
		};
	}
	if (err instanceof RepoTimeoutError) {
		return { ok: false, error: "github_timeout", retryable: true };
	}
	if (err instanceof RepoTreeTruncatedError) {
		return {
			ok: false,
			error: "tree_truncated",
			hint: "Pass explicit file paths to use the Contents API fallback.",
		};
	}
	if (err instanceof RepoUnsafeRefError) {
		return {
			ok: false,
			error: "invalid_path",
			hint: "Path/ref had an empty, '.' or '..' segment — pass clean relative paths.",
		};
	}
	return { ok: false, error: "repo_load_failed" };
}

class WorkspaceWriteError extends Error {
	readonly name = "WorkspaceWriteError";
}

const SELECTION_TOO_LARGE_HINT =
	"The selection exceeds the repo_load limits. Narrow it to the exact files you need (selection.paths lists the largest selectors), or use open_computer({ repository: true }) for a full checkout with native file tools.";

/**
 * Map a refused selection to repo_load's stable error codes, adding the
 * per-path sizes so the caller can narrow the request.
 */
function selectionTooLargeResult(
	err: RepoSelectionTooLargeError,
	maxFiles: number,
	written: number,
): Record<string, unknown> {
	const common = {
		ok: false,
		selection: err.selection,
		hint: SELECTION_TOO_LARGE_HINT,
		...(written > 0 ? { written } : {}),
	};
	if (err.reason === "file_count") {
		return {
			...common,
			error: "too_many_files",
			count: err.selection.fileCount,
			limit: maxFiles,
		};
	}
	return {
		...common,
		error: "batch_too_large",
		totalBytes: err.selection.totalBytes,
		limit: REPO_LOAD_MAX_TOTAL_BYTES,
	};
}

/** Minimal dependencies required by runRepoLoad. */
export interface RepoLoadDeps extends RepoAuthDeps {
	/** Workspace: write a file by path with string content. */
	writeFile: (path: string, content: string) => Promise<void>;
	/** Durable chunked storage; without it the buffered byte budget still applies. */
	writeFileStream?: (
		path: string,
		content: ReadableStream<Uint8Array>,
	) => Promise<void>;
}

export interface RepoLoadInput {
	tediId: string;
	paths: string[];
	ref?: string;
	maxFiles?: number;
}

/**
 * Core repo_load logic, injectable for unit testing.
 * Returns a structured result; never throws.
 */
export async function runRepoLoad(
	deps: RepoLoadDeps,
	input: RepoLoadInput,
): Promise<Record<string, unknown>> {
	const { tediId, paths, ref: inputRef, maxFiles: inputMaxFiles } = input;

	// 1. Load repo_config — distinguish a DB/parse error from a genuinely missing row
	let cfg: RepoConfig | null = null;
	{
		let repoConfig: string | null = null;
		let dbReadError = false;
		try {
			repoConfig = await getTediRuntimeRepoConfig(deps.db, tediId);
		} catch (err) {
			console.warn(`[repo_load] D1 read error for repo_config (${tediId})`, {
				exception: exceptionTopology(err),
			});
			dbReadError = true;
		}
		if (dbReadError) return { ok: false, error: "repo_config_read_failed" };

		if (repoConfig) {
			try {
				const parsed: unknown =
					typeof repoConfig === "string" ? JSON.parse(repoConfig) : repoConfig;
				if (parsed && typeof parsed === "object") {
					const c = parsed as Record<string, unknown>;
					if (typeof c.repoUrl === "string" && c.repoUrl.trim()) {
						cfg = {
							repoUrl: c.repoUrl,
							branch: typeof c.branch === "string" ? c.branch : undefined,
							worktreePath:
								typeof c.worktreePath === "string" ? c.worktreePath : undefined,
						};
					}
				}
			} catch (err) {
				console.warn(
					`[repo_load] JSON.parse error for repo_config (${tediId})`,
					{ exception: exceptionTopology(err) },
				);
				return { ok: false, error: "repo_config_read_failed" };
			}
		}
	}
	if (!cfg) return { ok: false, error: "no_repo_config" };

	// 2. Parse repo URL
	const parsed = parseRepoUrl(cfg.repoUrl);
	if (!parsed) return { ok: false, error: "invalid_repo_url" };
	const { owner, repo } = parsed;

	// 3. Resolve ref
	const rawRef =
		typeof inputRef === "string" && inputRef.trim()
			? inputRef.trim()
			: typeof cfg.branch === "string" && cfg.branch.trim()
				? cfg.branch.trim()
				: "main";
	const refSafe = /^[A-Za-z0-9._/-]+$/;
	if (!refSafe.test(rawRef)) return { ok: false, error: "invalid_ref" };
	// Reject dot-segments: any empty, '.', or '..' segment is a traversal attempt
	if (
		rawRef.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
	) {
		return { ok: false, error: "invalid_ref" };
	}
	const ref = rawRef;

	// 4. Load GITHUB_PAT
	let token: string | null = null;
	if (deps.masterKey) {
		try {
			const encryptedValue = await getTediRuntimeEncryptedSecret(
				deps.db,
				tediId,
				"GITHUB_PAT",
			);
			if (encryptedValue) {
				token = await decryptTediSecret(deps.masterKey, tediId, encryptedValue);
			}
		} catch {
			console.warn(`[repo_load] failed to load GITHUB_PAT for tedi ${tediId}`);
		}
	}
	if (!token) return { ok: false, error: "no_github_pat" };

	// 5. Validate paths — normalize trailing slash, reject dot-segments
	if (!Array.isArray(paths) || paths.length === 0) {
		return { ok: false, error: "paths_required" };
	}
	const validPaths = paths
		.filter((p): p is string => typeof p === "string" && p.trim().length > 0)
		.map((p) => {
			// Normalize: strip a single trailing '/' so "src/" → "src" for the
			// dot-segment check, but keep the value as-is for the API call because
			// the Contents API uses it as a prefix filter. Re-add the trailing slash
			// after validation to preserve the caller's intent as a prefix filter.
			const trimmed = p.trim();
			// Strip one or more trailing slashes to normalise e.g. "src/" → "src"
			return trimmed.replace(/\/+$/, "");
		});
	if (validPaths.length === 0) return { ok: false, error: "paths_required" };
	// Reject any path with dot-segments (traversal attempt)
	for (const p of validPaths) {
		if (p.split("/").some((seg) => seg === "." || seg === "..")) {
			return { ok: false, error: "invalid_path" };
		}
	}

	// 6. Clamp maxFiles
	const maxFiles =
		typeof inputMaxFiles === "number" &&
		Number.isFinite(inputMaxFiles) &&
		inputMaxFiles > 0
			? Math.min(Math.floor(inputMaxFiles), REPO_LOAD_MAX_FILES)
			: REPO_LOAD_MAX_FILES;

	// Chunked storage bounds memory independently of the total selection size.
	// String-only consumers still need the buffered byte budget.
	let written: Array<{ path: string; bytes: number }> = [];
	let skippedDirectories: string[] = [];
	let writes = 0;
	const writeFileStream = deps.writeFileStream;
	try {
		const result = await loadRepoFilesResult({
			owner,
			repo,
			ref,
			token,
			paths: validPaths,
			maxFiles,
			maxBytes: writeFileStream ? undefined : REPO_LOAD_MAX_TOTAL_BYTES,
			onFileStream: writeFileStream
				? async (file) => {
						try {
							await writeFileStream(
								`${REPO_LOAD_WORKSPACE_PREFIX}${file.path}`,
								file.content,
							);
							writes++;
						} catch {
							throw new WorkspaceWriteError();
						}
					}
				: undefined,
			onFile: async (file) => {
				try {
					await deps.writeFile(
						`${REPO_LOAD_WORKSPACE_PREFIX}${file.path}`,
						file.content,
					);
					writes++;
				} catch {
					throw new WorkspaceWriteError();
				}
			},
		});
		written = result.loaded;
		skippedDirectories = result.skippedDirectories;
	} catch (err) {
		if (err instanceof WorkspaceWriteError) {
			return { ok: false, error: "workspace_write_failed", written: writes };
		}
		if (err instanceof RepoSelectionTooLargeError) {
			return selectionTooLargeResult(err, maxFiles, writes);
		}
		return mapRepoError(err);
	}
	const totalBytes = written.reduce((sum, file) => sum + file.bytes, 0);

	const successResult: Record<string, unknown> = {
		ok: true,
		owner,
		repo,
		ref,
		workspacePrefix: REPO_LOAD_WORKSPACE_PREFIX,
		fileCount: written.length,
		totalBytes,
		files: written,
	};
	if (skippedDirectories.length > 0) {
		successResult.skippedDirectories = skippedDirectories;
		successResult.hint =
			"On large/truncated repos pass EXACT file paths; directory prefixes are not expanded here.";
	}
	return successResult;
}
