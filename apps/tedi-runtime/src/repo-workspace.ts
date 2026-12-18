export const REPO_LOAD_WORKSPACE_PREFIX = "repo/";
/** VFS directory the cloned working tree lands in (workspace "repo/"). */
export const REPO_CLONE_VFS_DIR = "/workspace/repo";

export interface RepoFallbackSnapshotFile {
	path: string;
	bytes?: number;
}

export interface RepoFallbackSnapshotDeps {
	mv: (from: string, to: string) => Promise<void>;
	mkdir: (path: string, options: { recursive: true }) => Promise<void>;
	rm: (
		path: string,
		options: { recursive: true; force: true },
	) => Promise<void>;
}

/**
 * Turn an additive `repo_load` result into the replacement semantics promised
 * by `clone_repo`. Rename the old tree aside and move only selected files back;
 * no file contents enter memory. A failed restore removes the partial snapshot.
 */
export async function replaceRepoFallbackSnapshot(
	deps: RepoFallbackSnapshotDeps,
	files: RepoFallbackSnapshotFile[],
): Promise<void> {
	const seen = new Set<string>();
	for (const file of files) {
		const path = file.path.trim();
		if (
			!path ||
			path.startsWith("/") ||
			path
				.split("/")
				.some((segment) => !segment || segment === "." || segment === "..") ||
			seen.has(path)
		) {
			throw new Error("invalid fallback snapshot file set");
		}
		seen.add(path);
	}

	const stage = `.repo-snapshot-${crypto.randomUUID()}`;
	const removeOptions = { recursive: true, force: true } as const;
	if (seen.size === 0) {
		await deps.rm("repo", removeOptions);
		return;
	}
	await deps.mv("repo", stage);
	try {
		for (const path of seen) {
			const target = `${REPO_LOAD_WORKSPACE_PREFIX}${path}`;
			await deps.mkdir(target.slice(0, target.lastIndexOf("/")), {
				recursive: true,
			});
			await deps.mv(`${stage}/${path}`, target);
		}
	} catch (error) {
		await deps.rm("repo", removeOptions).catch(() => {});
		throw error;
	} finally {
		await deps.rm(stage, removeOptions);
	}
}

/**
 * Confine a caller-supplied `run_git` cwd to `REPO_CLONE_VFS_DIR` or a
 * subdirectory of it. Accepts undefined (defaults to the repo root),
 * the relative "repo" convention, and absolute VFS paths; rejects any cwd
 * that escapes the repo root. Pure/testable.
 */
export function confineGitCwd(
	cwd: unknown,
): { ok: true; cwd: string } | { ok: false; error: string } {
	if (cwd === undefined || cwd === null || cwd === "") {
		return { ok: true, cwd: REPO_CLONE_VFS_DIR };
	}
	if (typeof cwd !== "string") return { ok: false, error: "invalid_cwd" };
	const trimmed = cwd.trim();
	if (trimmed === "") return { ok: true, cwd: REPO_CLONE_VFS_DIR };
	// Normalize against the repo root: relative joins under it, absolute is
	// taken as-is, then `.`/`..` collapse and the result must stay inside.
	const joined = trimmed.startsWith("/")
		? trimmed
		: `${REPO_CLONE_VFS_DIR}/${trimmed.replace(/^\.\//, "")}`;
	const out: string[] = [];
	for (const seg of joined.split("/")) {
		if (seg === "" || seg === ".") continue;
		if (seg === "..") {
			out.pop();
			continue;
		}
		out.push(seg);
	}
	const normalized = `/${out.join("/")}`;
	if (
		normalized !== REPO_CLONE_VFS_DIR &&
		!normalized.startsWith(`${REPO_CLONE_VFS_DIR}/`)
	) {
		return { ok: false, error: "cwd_escapes_repo" };
	}
	return { ok: true, cwd: normalized };
}
