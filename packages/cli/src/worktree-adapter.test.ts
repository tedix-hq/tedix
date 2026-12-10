import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { afterAll, describe, expect, test } from "bun:test";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	cleanupAttemptWorktrees as cleanupAttemptWorktreesUntimed,
	provisionAttemptWorktree as provisionAttemptWorktreeUntimed,
} from "./worktree-adapter";

function timed<T>(label: string, run: () => T): T {
	const started = performance.now();
	const result = run();
	const elapsed = performance.now() - started;
	if (elapsed >= 250)
		console.error(`[timing] ${label}: ${elapsed.toFixed(0)}ms`);
	return result;
}

const provisionAttemptWorktree: typeof provisionAttemptWorktreeUntimed = (
	request,
) =>
	timed("provisionAttemptWorktree", () =>
		provisionAttemptWorktreeUntimed(request),
	);
const cleanupAttemptWorktrees: typeof cleanupAttemptWorktreesUntimed = (
	request,
) =>
	timed("cleanupAttemptWorktrees", () =>
		cleanupAttemptWorktreesUntimed(request),
	);

/**
 * MUST spawn git with {@link detachedGitEnv}. The pre-push hook runs this suite
 * with `GIT_DIR` pointing at the real repository, and a child git that inherits
 * it ignores both its own `cwd` and the path argument: `git init --bare
 * <tmp>/remote.git` then re-initialises the actual checkout as bare, which
 * breaks every worktree in the repo.
 */
function git(cwd: string, args: string[]): string {
	return timed(`git ${args.join(" ")}`, () =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: detachedGitEnv(),
		}).trim(),
	);
}

const fixtureDirectories: string[] = [];
afterAll(() => {
	for (const path of fixtureDirectories)
		rmSync(path, { recursive: true, force: true });
});

function fixture(): { repo: string; root: string } {
	const base = mkdtempSync(join(tmpdir(), "tedix-worktree-test-"));
	fixtureDirectories.push(base);
	const remote = join(base, "remote.git");
	const repo = join(base, "repo");
	const root = join(base, "worktrees");
	mkdirSync(repo);
	git(base, ["init", "--bare", remote]);
	git(repo, ["init", "-b", "main"]);
	git(repo, ["config", "user.name", "Tedix Test"]);
	git(repo, ["config", "user.email", "test@tedix.dev"]);
	writeFileSync(join(repo, "README.md"), "fixture\n");
	git(repo, ["add", "README.md"]);
	git(repo, ["commit", "-m", "fixture"]);
	git(repo, ["remote", "add", "origin", remote]);
	git(repo, ["push", "-u", "origin", "main"]);
	return { repo, root };
}

const ownership = {
	workItemId: "5eed0012-0000-4000-8000-000000000012",
	attemptId: "5eed0023-0000-4000-8000-000000000023",
	agentSession: "codex:session",
};

describe("cleanupAttemptWorktrees", () => {
	test("preserves an unpushed worktree and its marker", () => {
		const { repo, root } = fixture();
		const tree = provisionAttemptWorktree({ ...ownership, cwd: repo, root });
		writeFileSync(join(tree.path, "README.md"), "changed\n");
		git(tree.path, ["add", "README.md"]);
		git(tree.path, ["commit", "-m", "unpushed"]);
		const results = cleanupAttemptWorktrees({
			...ownership,
			cwd: repo,
		});
		expect(results.every((x) => !x.removed)).toBe(true);
		expect(results).toHaveLength(1);
		expect(existsSync(tree.path)).toBe(true);
		expect(existsSync(`${tree.path}.tedix.json`)).toBe(true);
	});
});
