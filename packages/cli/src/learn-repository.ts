/** `git@github.com:a/b.git` or `https://github.com/a/b.git` as `https://github.com/a/b`. */
export function repoWebUrl(origin: string | null): string | null {
	if (!origin) return null;
	const ssh = /^git@([^:]+):(.+?)(?:\.git)?$/.exec(origin.trim());
	if (ssh) return `https://${ssh[1]}/${ssh[2]}`;
	const web = /^https?:\/\/(?:[^@/]+@)?([^/]+)\/(.+?)(?:\.git)?\/?$/.exec(
		origin.trim(),
	);
	return web ? `https://${web[1]}/${web[2]}` : null;
}

/** Where a session's checkout lives: a worktree path names its repository. */
export function repositoryOf(cwd: string | null): string | null {
	if (!cwd) return null;
	const worktree =
		/\/(?:\.claude|\.codex)\/worktrees\/[^/]+\/([^/]+)/.exec(cwd) ??
		/\/\.codex\/worktrees\/[^/]+\/([^/]+)/.exec(cwd);
	if (worktree) return worktree[1]!;
	const marker = cwd.indexOf("/.claude/worktrees/");
	const base = marker > 0 ? cwd.slice(0, marker) : cwd;
	const github = /\/GitHub\/([^/]+)/.exec(base);
	if (github) return github[1]!;
	return null;
}
