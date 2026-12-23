import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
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
const nextAttempt = "739bd035-d548-45cb-b1ff-381364c73498";

describe("provisionAttemptWorktree", () => {
	test("reuses only the owner's checkout and keeps attempts in sibling directories", () => {
		const { repo } = fixture();
		const request = { ...ownership, cwd: repo };
		const tree = provisionAttemptWorktree(request);
		const foreign = { ...request, agentSession: "codex:other" };
		expect(() => provisionAttemptWorktree(foreign)).toThrow(/not owned/);
		expect(cleanupAttemptWorktrees(foreign)).toEqual([]);
		expect(provisionAttemptWorktree(request)).toMatchObject({
			path: tree.path,
			reused: true,
		});

		const sibling = provisionAttemptWorktree({
			...request,
			cwd: tree.path,
			attemptId: nextAttempt,
		});
		expect(dirname(sibling.path)).toBe(dirname(tree.path));
		expect(git(repo, ["status", "--porcelain"])).toBe("");
		expect(cleanupAttemptWorktrees(request)).toEqual([
			{ path: tree.path, removed: true },
		]);
		expect(existsSync(sibling.path)).toBe(true);
		expect(existsSync(`${sibling.path}.tedix.json`)).toBe(true);
	});

	test("rejects a root that resolves inside the primary checkout", () => {
		const { repo, root } = fixture();
		symlinkSync(repo, root);
		const worktrees = git(repo, ["worktree", "list", "--porcelain"]);
		expect(() =>
			provisionAttemptWorktree({ ...ownership, cwd: repo, root }),
		).toThrow(/worktree root inside the repository/i);
		expect(git(repo, ["worktree", "list", "--porcelain"])).toBe(worktrees);
	});

	test("sweeps only recognized sidecars for absent checkouts in the selected root", () => {
		const { repo, root } = fixture();
		const request = { ...ownership, cwd: repo, root };
		const orphan = provisionAttemptWorktree(request);
		const live = provisionAttemptWorktree({
			...request,
			attemptId: nextAttempt,
		});
		const linked = provisionAttemptWorktree({
			...request,
			attemptId: "cf9b7640-b3de-460f-90c6-00aa5a8f60bf",
		});
		const orphanMarker = `${orphan.path}.tedix.json`;
		const outside = join(repo, basename(orphanMarker));
		writeFileSync(outside, readFileSync(orphanMarker));
		git(repo, ["worktree", "remove", orphan.path]);
		git(repo, ["worktree", "remove", linked.path]);
		symlinkSync(join(root, "missing-target"), linked.path);

		provisionAttemptWorktree({ ...request, attemptId: nextAttempt });
		expect(existsSync(orphanMarker)).toBe(false);
		for (const marker of [
			outside,
			`${live.path}.tedix.json`,
			`${linked.path}.tedix.json`,
		]) {
			expect(existsSync(marker)).toBe(true);
		}

		git(repo, ["branch", "-d", orphan.branch]);
		writeFileSync(orphanMarker, "{}\n");
		expect(() => provisionAttemptWorktree(request)).toThrow(/sidecar/);
		expect(readFileSync(orphanMarker, "utf8")).toBe("{}\n");
		expect(existsSync(orphan.path)).toBe(false);
	});
});

describe("cleanupAttemptWorktrees", () => {
	test("keeps local work through untracked, unpushed, and unavailable remote states", () => {
		const { repo, root } = fixture();
		const request = { ...ownership, cwd: repo };
		const tree = provisionAttemptWorktree({ ...request, root });
		const marker = `${tree.path}.tedix.json`;
		const file = join(tree.path, "new.txt");
		const expectRetained = () => {
			expect(cleanupAttemptWorktrees(request)).toEqual([
				expect.objectContaining({ path: tree.path, removed: false }),
			]);
			expect(readFileSync(file, "utf8")).toBe("local work\n");
			expect(existsSync(marker)).toBe(true);
		};

		writeFileSync(file, "local work\n");
		expectRetained();
		git(tree.path, ["add", "new.txt"]);
		git(tree.path, ["commit", "-m", "unpushed"]);
		expectRetained();

		git(tree.path, ["push", "origin", "HEAD:main"]);
		git(repo, ["remote", "set-url", "origin", join(root, "missing.git")]);
		expectRetained();
	});

	test("drops an orphaned sidecar without deleting the moved checkout", () => {
		const { repo, root } = fixture();
		const request = { ...ownership, cwd: repo };
		const tree = provisionAttemptWorktree({ ...request, root });
		const moved = join(root, "moved-checkout");
		renameSync(tree.path, moved);

		expect(cleanupAttemptWorktrees(request)).toEqual([
			{ path: tree.path, removed: true },
		]);
		expect(existsSync(`${tree.path}.tedix.json`)).toBe(false);
		expect(readFileSync(join(moved, "README.md"), "utf8")).toBe("fixture\n");
	});

	test("removes a published checkout after ownership and lock checks while the shared ref is locked", () => {
		const { repo, root } = fixture();
		const tree = provisionAttemptWorktree({ ...ownership, cwd: repo, root });
		const request = { ...ownership, cwd: tree.path };
		const marker = `${tree.path}.tedix.json`;
		const expectRetained = () => {
			expect(cleanupAttemptWorktrees(request)).toEqual([
				expect.objectContaining({ path: tree.path, removed: false }),
			]);
			expect(existsSync(tree.path)).toBe(true);
			expect(existsSync(marker)).toBe(true);
		};

		git(repo, ["worktree", "lock", tree.path]);
		expectRetained();
		git(repo, ["worktree", "unlock", tree.path]);
		git(tree.path, ["checkout", "-b", "other"]);
		expectRetained();
		git(tree.path, ["checkout", tree.branch]);

		writeFileSync(join(tree.path, "README.md"), "published\n");
		git(tree.path, ["add", "README.md"]);
		git(tree.path, ["commit", "-m", "published"]);
		const staleMain = git(repo, ["rev-parse", "origin/main"]);
		git(tree.path, ["push", "origin", "HEAD:main"]);
		git(repo, ["update-ref", "refs/remotes/origin/main", staleMain]);
		writeFileSync(
			join(repo, ".git", "refs", "remotes", "origin", "main.lock"),
			"",
		);

		expect(cleanupAttemptWorktrees(request)).toEqual([
			{ path: tree.path, removed: true },
		]);
		expect(git(repo, ["rev-parse", "origin/main"])).toBe(staleMain);
		expect(existsSync(tree.path)).toBe(false);
		expect(existsSync(marker)).toBe(false);
	});
});
