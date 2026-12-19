import type { ScopedComputerWorkspace } from "./computer-workspace-scope";
import type { RepoCommitFenceChange } from "./repo-commit-declaration";

const REPO_PREFIX = "repo/";
type ProposalWorkspace = Pick<ScopedComputerWorkspace["workspace"], "readFile">;

/** Normalize a workspace path and reject empty or dot-segment components. */
function validateGitPath(
	wsPath: string,
): { gitPath: string } | { ok: false; error: "invalid_path"; path: string } {
	const gitPath = wsPath.startsWith(REPO_PREFIX)
		? wsPath.slice(REPO_PREFIX.length)
		: wsPath;
	if (
		gitPath.startsWith("/") ||
		gitPath.split("/").some((seg) => seg === "" || seg === "." || seg === "..")
	) {
		return { ok: false, error: "invalid_path", path: wsPath };
	}
	return { gitPath };
}

export async function readRepoCommitProposalChanges(
	input: { paths: string[]; deletePaths?: string[] },
	workspace: ProposalWorkspace,
): Promise<
	| { ok: true; changes: RepoCommitFenceChange[] }
	| { ok: false; error: "invalid_path" | "workspace_read_failed"; path: string }
	| { ok: false; error: "no_changes" }
> {
	const changes: RepoCommitFenceChange[] = [];

	for (const wsPath of input.paths) {
		const validated = validateGitPath(wsPath);
		if ("ok" in validated) return validated;
		const { gitPath } = validated;
		let content: string | null = null;
		try {
			content = await workspace.readFile(`${REPO_PREFIX}${gitPath}`);
		} catch {
			return { ok: false, error: "workspace_read_failed", path: wsPath };
		}
		changes.push({ path: gitPath, content });
	}

	for (const wsPath of input.deletePaths ?? []) {
		const validated = validateGitPath(wsPath);
		if ("ok" in validated) return validated;
		changes.push({ path: validated.gitPath, content: null });
	}

	if (changes.length === 0) return { ok: false, error: "no_changes" };
	return { ok: true, changes };
}

export async function repoCommitProposalFilesMatch(
	changes: RepoCommitFenceChange[],
	workspace: ProposalWorkspace,
): Promise<boolean> {
	const matches = await Promise.all(
		changes
			.filter((change) => change.content !== null)
			.map(
				async (change) =>
					(await workspace.readFile(`${REPO_PREFIX}${change.path}`)) ===
					change.content,
			),
	);
	return matches.every(Boolean);
}
