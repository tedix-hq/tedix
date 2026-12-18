import { describe, expect, it } from "vite-plus/test";
import { resolveRepoWorkdir } from "./repo-workdir";

function resolveConfiguredWorkdir(worktreePath: string) {
	return resolveRepoWorkdir(
		{
			repoUrl: "https://github.com/owner/repo.git",
			branch: "main",
			worktreePath,
		},
		"/repos",
		"configured-or-derived",
	);
}

describe("configured repository worktree paths", () => {
	it.each([
		"/repos",
		"/repos/",
		"/repos/.",
		"/repos/owner/.",
		"/repos//x",
		"/repos/owner/repo/",
		"/repos/owner/../repo",
	])("rejects %s", (worktreePath) => {
		expect(() => resolveConfiguredWorkdir(worktreePath)).toThrow();
	});

	it("accepts a repository path under the root", () => {
		expect(resolveConfiguredWorkdir("/repos/owner/repo")).toBe(
			"/repos/owner/repo",
		);
	});
});
