import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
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

describe("provisionAttemptWorktree", () => {
	test("creates a clean attempt-unique worktree and idempotently reuses it", () => {
		const { repo, root } = fixture();
		const request = {
			cwd: repo,
			root,
			workItemId: "5eed0012-0000-4000-8000-000000000012",
			attemptId: "5eed0023-0000-4000-8000-000000000023",
			agentSession: "codex:session",
		};
		const created = provisionAttemptWorktree(request);
		expect(created.reused).toBe(false);
		expect(git(created.path, ["status", "--porcelain"])).toBe("");
		expect(existsSync(`${created.path}.tedix.json`)).toBe(true);
		expect(provisionAttemptWorktree(request)).toEqual({
			...created,
			reused: true,
		});
	});

	test("refuses foreign metadata and roots inside the primary repository", () => {
		const { repo, root } = fixture();
		const request = {
			cwd: repo,
			root,
			workItemId: "5eed0012-0000-4000-8000-000000000012",
			attemptId: "5eed0023-0000-4000-8000-000000000023",
			agentSession: "codex:session",
		};
		const created = provisionAttemptWorktree(request);
		const marker = JSON.parse(
			readFileSync(`${created.path}.tedix.json`, "utf8"),
		);
		writeFileSync(
			`${created.path}.tedix.json`,
			JSON.stringify({ ...marker, attemptId: "foreign" }),
		);
		expect(() => provisionAttemptWorktree(request)).toThrow(
			"Refusing to reuse",
		);
		expect(() =>
			provisionAttemptWorktree({ ...request, root: join(repo, "nested") }),
		).toThrow("must be under .worktrees");
	});

	test("refuses branch collisions and symlinked roots without deleting either", () => {
		const { repo, root } = fixture();
		const request = {
			cwd: repo,
			root,
			workItemId: "5eed0012-0000-4000-8000-000000000012",
			attemptId: "5eed0023-0000-4000-8000-000000000023",
			agentSession: "codex:session",
		};
		const branch = "codex/work-5eed0012-5eed0023";
		git(repo, ["branch", branch]);
		expect(() => provisionAttemptWorktree(request)).toThrow();
		expect(git(repo, ["branch", "--list", branch])).toContain(branch);

		const linkedRoot = join(root, "linked-root");
		mkdirSync(root, { recursive: true });
		symlinkSync(repo, linkedRoot);
		expect(() =>
			provisionAttemptWorktree({
				...request,
				attemptId: "739bd035-d548-45cb-b1ff-381364c73498",
				root: linkedRoot,
			}),
		).toThrow("must be under .worktrees");
		expect(existsSync(linkedRoot)).toBe(true);
	});

	test("refuses a foreign sidecar before creating a worktree", () => {
		const { repo, root } = fixture();
		const path = join(root, "5eed0012-5eed0023");
		mkdirSync(root, { recursive: true });
		writeFileSync(`${path}.tedix.json`, "{}\n");
		expect(() =>
			provisionAttemptWorktree({
				cwd: repo,
				root,
				workItemId: "5eed0012-0000-4000-8000-000000000012",
				attemptId: "5eed0023-0000-4000-8000-000000000023",
				agentSession: "codex:session",
			}),
		).toThrow("sidecar already exists");
		expect(existsSync(path)).toBe(false);
	});

	test("sweeps only its own markers beside missing worktrees in the selected root", () => {
		const { repo, root } = fixture();
		const orphan = provisionAttemptWorktree({ ...ownership, cwd: repo, root });
		const orphanMarker = `${orphan.path}.tedix.json`;
		const contents = readFileSync(orphanMarker, "utf8");
		const liveRequest = {
			...ownership,
			attemptId: "739bd035-d548-45cb-b1ff-381364c73498",
			cwd: repo,
			root,
		};
		const live = provisionAttemptWorktree(liveRequest);
		const linked = provisionAttemptWorktree({
			...liveRequest,
			attemptId: "cf9b7640-b3de-460f-90c6-00aa5a8f60bf",
		});
		git(repo, ["worktree", "remove", orphan.path]);
		git(repo, ["worktree", "remove", linked.path]);
		symlinkSync(join(root, "missing-target"), linked.path);

		const foreign = join(root, "foreign.tedix.json");
		writeFileSync(foreign, contents);
		const otherRoot = join(repo, ".worktrees");
		mkdirSync(otherRoot);
		const outside = join(otherRoot, "5eed0012-5eed0023.tedix.json");
		writeFileSync(outside, contents);
		expect(provisionAttemptWorktree(liveRequest).reused).toBe(true);
		expect(existsSync(orphanMarker)).toBe(false);
		for (const file of [
			foreign,
			`${linked.path}.tedix.json`,
			outside,
			`${live.path}.tedix.json`,
		])
			expect(existsSync(file)).toBe(true);
	});
});

const ownership = {
	workItemId: "5eed0012-0000-4000-8000-000000000012",
	attemptId: "5eed0023-0000-4000-8000-000000000023",
	agentSession: "codex:session",
};

describe("cleanupAttemptWorktrees", () => {
	test("defaults inside the primary repo, also when started from a linked worktree", () => {
		const { repo } = fixture();
		const first = provisionAttemptWorktree({ ...ownership, cwd: repo });
		expect(first.path).toBe(
			join(realpathSync(repo), ".worktrees", "5eed0012-5eed0023"),
		);
		expect(git(repo, ["status", "--porcelain"])).toBe("");
		const second = provisionAttemptWorktree({
			...ownership,
			cwd: first.path,
			attemptId: "739bd035-d548-45cb-b1ff-381364c73498",
		});
		expect(second.path).toBe(
			join(realpathSync(repo), ".worktrees", "5eed0012-739bd035"),
		);
		expect(cleanupAttemptWorktrees({ ...ownership, cwd: repo })).toEqual([
			{ path: first.path, removed: true },
		]);
		expect(existsSync(first.path)).toBe(false);
		expect(existsSync(`${first.path}.tedix.json`)).toBe(false);
		expect(existsSync(second.path)).toBe(true);
	});

	test("drops the owned sidecar if the registered checkout is already gone", () => {
		const { repo, root } = fixture();
		const tree = provisionAttemptWorktree({ ...ownership, cwd: repo, root });
		renameSync(tree.path, join(root, "moved-checkout"));
		expect(cleanupAttemptWorktrees({ ...ownership, cwd: repo })).toEqual([
			{ path: tree.path, removed: true },
		]);
		expect(existsSync(`${tree.path}.tedix.json`)).toBe(false);
		expect(existsSync(join(root, "moved-checkout", "README.md"))).toBe(true);
	});

	for (const state of [
		"dirty",
		"untracked",
		"unpushed",
		"locked",
		"foreign-session",
		"foreign-attempt",
		"branch-drift",
		"fetch-failure",
	] as const) {
		test(`preserves ${state} worktrees and their markers`, () => {
			const { repo, root } = fixture();
			const tree = provisionAttemptWorktree({ ...ownership, cwd: repo, root });
			if (state === "dirty")
				writeFileSync(join(tree.path, "README.md"), "changed\n");
			if (state === "untracked")
				writeFileSync(join(tree.path, "new.txt"), "untracked\n");
			if (state === "unpushed") {
				writeFileSync(join(tree.path, "README.md"), "changed\n");
				git(tree.path, ["add", "README.md"]);
				git(tree.path, ["commit", "-m", "unpushed"]);
			}
			if (state === "locked") git(repo, ["worktree", "lock", tree.path]);
			if (state === "branch-drift") git(tree.path, ["checkout", "-b", "other"]);
			if (state === "fetch-failure")
				git(repo, ["remote", "set-url", "origin", join(root, "missing.git")]);
			const results = cleanupAttemptWorktrees({
				...ownership,
				cwd: repo,
				...(state === "foreign-session" ? { agentSession: "codex:other" } : {}),
				...(state === "foreign-attempt" ? { attemptId: "other" } : {}),
			});
			expect(results.every((x) => !x.removed)).toBe(true);
			if (!state.startsWith("foreign")) expect(results).toHaveLength(1);
			expect(existsSync(tree.path)).toBe(true);
			expect(existsSync(`${tree.path}.tedix.json`)).toBe(true);
		});
	}
	test("removes a pushed custom-root worktree while the shared origin/main ref is locked", () => {
		const { repo, root } = fixture();
		const tree = provisionAttemptWorktree({ ...ownership, cwd: repo, root });
		writeFileSync(join(tree.path, "README.md"), "pushed\n");
		git(tree.path, ["add", "README.md"]);
		git(tree.path, ["commit", "-m", "pushed"]);
		const old = git(repo, ["rev-parse", "origin/main"]);
		git(tree.path, ["push", "origin", "HEAD:main"]);
		git(repo, ["update-ref", "refs/remotes/origin/main", old]);
		const refLock = join(
			repo,
			".git",
			"refs",
			"remotes",
			"origin",
			"main.lock",
		);
		writeFileSync(refLock, "");
		expect(cleanupAttemptWorktrees({ ...ownership, cwd: tree.path })).toEqual([
			{ path: tree.path, removed: true },
		]);
		expect(git(repo, ["rev-parse", "origin/main"])).toBe(old);
		expect(existsSync(`${tree.path}.tedix.json`)).toBe(false);
	});
});
