import { loadRepoAuth, type RepoAuthDeps } from "./repo-auth";
import {
	probeRepoCheckoutKb,
	REPO_CLONE_MAX_CHECKOUT_KB,
} from "./repo-checkout-budget";
import {
	REPO_CLONE_VFS_DIR,
	REPO_LOAD_WORKSPACE_PREFIX,
	type RepoFallbackSnapshotFile,
} from "./repo-workspace";

export interface RepoCloneDeps extends RepoAuthDeps {
	/** Typed clone over the workspace VFS (GitClient.clone). */
	clone: (options: {
		url: string;
		dir: string;
		ref?: string;
		paths?: string[];
		depth?: number;
		singleBranch?: boolean;
		headers?: Record<string, string>;
	}) => Promise<void>;
	/**
	 * Reset hook for `REPO_CLONE_VFS_DIR`. Every clone/fallback attempt clears
	 * the prior view before writing, and failures clear partial output again.
	 * Without this hook clone_repo fails closed instead of overlaying refs.
	 */
	removeCloneDir?: () => Promise<void>;
	/**
	 * Exact-file fallback used when the whole repository is too large for a
	 * native isomorphic-git clone. This deliberately does not fabricate a
	 * `.git`: callers get an explicit file-load mode and `gitAvailable:false`.
	 */
	loadFilesFallback?: (input: {
		ref?: string;
		paths: string[];
	}) => Promise<Record<string, unknown>>;
	/**
	 * Replace `repo/` with the exact successful fallback file set. A fallback
	 * must fail closed when this hook is absent or fails: overlaying files onto
	 * a durable prior checkout would mix refs/path sets and make later analysis
	 * appear source-grounded when it is reading stale files.
	 */
	replaceFallbackSnapshot?: (
		files: RepoFallbackSnapshotFile[],
	) => Promise<void>;
	/** Injectable for tests; defaults to global fetch (size probe). */
	fetchImpl?: typeof fetch;
}

/**
 * clone_repo core: shallow (default depth 1, single branch), optionally
 * sparse via `paths`, into the durable repo/ workspace with a real
 * `.git`. Auth via the tedi's GITHUB_PAT (Basic, x-access-token).
 * Never throws; structured results mirror runRepoLoad's error codes.
 */
export async function runRepoClone(
	deps: RepoCloneDeps,
	input: { tediId: string; ref?: string; paths?: string[]; depth?: number },
): Promise<Record<string, unknown>> {
	const auth = await loadRepoAuth(deps, input.tediId);
	if (!auth.ok) return auth;

	const rawRef = input.ref?.trim() || auth.branch?.trim() || undefined;
	if (rawRef !== undefined) {
		if (
			!/^[A-Za-z0-9._/-]+$/.test(rawRef) ||
			rawRef.split("/").some((s) => s === "" || s === "." || s === "..")
		) {
			return { ok: false, error: "invalid_ref" };
		}
	}
	const paths = input.paths
		?.filter((p) => typeof p === "string" && p.trim().length > 0)
		.map((p) => p.trim().replace(/\/+$/, ""));
	if (paths) {
		for (const p of paths) {
			if (p.split("/").some((s) => s === "." || s === "..")) {
				return { ok: false, error: "invalid_path" };
			}
		}
	}
	const depth =
		typeof input.depth === "number" &&
		Number.isFinite(input.depth) &&
		input.depth > 0
			? Math.min(Math.floor(input.depth), 50)
			: 1;

	// Pre-flight checkout-size ceiling. This applies to sparse checkouts too:
	// @cloudflare/computer uses isomorphic-git, whose `paths` option limits
	// only working-tree materialization. The clone still downloads every blob
	// reachable from the tip tree and retains an unbounded pack/index cache in
	// the DO, so exempting sparse clones can still exhaust isolate memory.
	const size = await probeRepoCheckoutKb(
		{ ...auth, ...(rawRef ? { ref: rawRef } : {}) },
		deps.fetchImpl,
	);
	const resetCloneDir = async (): Promise<boolean> => {
		if (!deps.removeCloneDir) return false;
		try {
			await deps.removeCloneDir();
			return true;
		} catch (error) {
			console.warn(
				"[repo clone] repo snapshot reset failed",
				error instanceof Error ? error.name : "UnknownError",
			);
			return false;
		}
	};
	if (!size.ok) {
		const oversizedClone = {
			ok: false,
			error: "too_large_for_native",
			escalate: "workstation",
			checkoutKb: size.checkoutKb,
			limitKb: REPO_CLONE_MAX_CHECKOUT_KB,
			oversizeReason: size.reason,
			hint:
				paths && paths.length > 0
					? "Repository exceeds the in-DO Git clone ceiling. Exact paths can still be loaded natively without .git; use open_computer({ repository: true }) for real Git or a full checkout."
					: "Repository exceeds the in-DO Git clone ceiling. Retry with exact paths for the automatic repo_load fallback, or use open_computer({ repository: true }) for real Git or a full checkout.",
		};

		if (paths && paths.length > 0 && deps.loadFilesFallback) {
			if (!(await resetCloneDir())) {
				return {
					...oversizedClone,
					error: "repo_snapshot_reset_failed",
				};
			}
			try {
				const fallback = await deps.loadFilesFallback({
					...(rawRef ? { ref: rawRef } : {}),
					paths,
				});
				if (fallback.ok === true) {
					const fallbackFiles = fallback.files;
					if (!Array.isArray(fallbackFiles)) {
						await resetCloneDir();
						return {
							...oversizedClone,
							error: "repo_load_fallback_isolation_unavailable",
							fallback: { attempted: true, result: fallback },
						};
					}
					const files = fallbackFiles.filter(
						(file): file is RepoFallbackSnapshotFile =>
							Boolean(file) &&
							typeof file === "object" &&
							typeof (file as { path?: unknown }).path === "string",
					);
					if (
						files.length !== fallbackFiles.length ||
						!deps.replaceFallbackSnapshot
					) {
						await resetCloneDir();
						return {
							...oversizedClone,
							error: "repo_load_fallback_isolation_unavailable",
							fallback: { attempted: true, result: fallback },
						};
					}
					try {
						await deps.replaceFallbackSnapshot(files);
					} catch {
						await resetCloneDir();
						return {
							...oversizedClone,
							error: "repo_load_fallback_isolation_failed",
							fallback: { attempted: true, result: fallback },
						};
					}
					return {
						...fallback,
						ok: true,
						mode: "repo_load_fallback",
						gitAvailable: false,
						snapshotIsolated: true,
						cloneSkipped: {
							reason: "too_large_for_native",
							checkoutKb: size.checkoutKb,
							limitKb: REPO_CLONE_MAX_CHECKOUT_KB,
							oversizeReason: size.reason,
						},
						hint: "repo/ was replaced with the exact requested files without a .git directory because the repository exceeds the native clone ceiling. Continue with workspace tools and repo_commit; use open_computer({ repository: true }) for the full Git checkout, installed software, builds, or full-repository validation.",
					};
				}
				await resetCloneDir();
				return {
					...oversizedClone,
					// A refused selection carries per-path sizes; surface them so the
					// caller narrows the paths instead of retrying the same request.
					...(fallback.selection
						? { selection: fallback.selection, hint: fallback.hint }
						: {}),
					fallback: { attempted: true, result: fallback },
				};
			} catch (err) {
				await resetCloneDir();
				console.warn(
					"[repo clone] exact-file native fallback failed",
					err instanceof Error ? err.name : "UnknownError",
				);
				return {
					...oversizedClone,
					fallback: { attempted: true, error: "repo_load_fallback_failed" },
				};
			}
		}

		return oversizedClone;
	}

	const url = `https://github.com/${auth.owner}/${auth.repo}.git`;
	const basic = btoa(`x-access-token:${auth.token}`);
	if (!(await resetCloneDir())) {
		return {
			ok: false,
			error: "repo_snapshot_reset_failed",
			escalate: "workstation",
		};
	}
	try {
		await deps.clone({
			url,
			dir: REPO_CLONE_VFS_DIR,
			...(rawRef ? { ref: rawRef } : {}),
			...(paths && paths.length > 0 ? { paths } : {}),
			depth,
			singleBranch: true,
			headers: { Authorization: `Basic ${basic}` },
		});
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		// A failed clone can leave a partial tree that breaks the next retry;
		// clean it so a retry re-clones from scratch (fail-soft — a cleanup
		// error must not mask the original clone failure).
		await resetCloneDir();
		// Never leak the token; surface a bounded, sanitized reason.
		return {
			ok: false,
			error: "clone_failed",
			reason: message.replaceAll(auth.token, "[redacted]").slice(0, 300),
		};
	}
	return {
		ok: true,
		owner: auth.owner,
		repo: auth.repo,
		ref: rawRef ?? "(remote default)",
		depth,
		sparse: paths && paths.length > 0 ? paths : undefined,
		workspacePrefix: REPO_LOAD_WORKSPACE_PREFIX,
		gitAvailable: true,
		snapshotIsolated: true,
		hint: "Working tree is under repo/ with a real .git — use run_git for status/diff/log/commit and repo_commit for approval-gated pushes.",
	};
}
