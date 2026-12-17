import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { appendLocalRepoContext, resolveCommitFlag } from "./local-context";

test("rejects a Git option as a commit revision", () => {
	const cwd = mkdtempSync(join(tmpdir(), "tedix-local-context-"));
	try {
		execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
			cwd,
			env: detachedGitEnv(),
		});

		expect(() => resolveCommitFlag("--all", cwd)).toThrow(
			"--commit --all does not resolve to a commit in this repository.",
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("chat repository status stays within 50 lines and counts omitted entries", () => {
	const cwd = mkdtempSync(join(tmpdir(), "tedix-local-context-"));
	try {
		execFileSync("git", ["init", "--quiet", "--initial-branch=main"], {
			cwd,
			env: detachedGitEnv(),
		});
		for (let index = 1; index <= 52; index++) {
			writeFileSync(
				join(cwd, `file-${String(index).padStart(2, "0")}.txt`),
				"",
			);
		}

		const rendered = appendLocalRepoContext("Show my changes", cwd);
		const lines = rendered.split("\n");
		const heading = lines.indexOf("- gitStatus:");
		expect(heading).toBeGreaterThan(-1);
		const status = lines.slice(heading + 1);
		expect(status).toHaveLength(50);
		expect(status[0]).toMatch(/^  ## .*main$/);
		expect(status[48]).toBe("  ?? file-48.txt");
		expect(status[49]).toBe("  +4 more");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
