import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { detachedGitEnv } from "../oss/git-env.ts";
import { cliBundledPaths, planCliRelease } from "./plan-cli-release.ts";

test("plans only changed CLI inputs on certified main newer than the stable tag", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cli-release-plan-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: detachedGitEnv(),
		}).trim();
	const commit = (file: string) => {
		const path = join(cwd, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, file);
		git("add", "--", file);
		git("commit", "-qm", file);
		return git("rev-parse", "HEAD");
	};
	const mainAt = (sha: string) =>
		git("update-ref", "refs/remotes/origin/main", sha);

	try {
		git("init", "-q", "--initial-branch=main");
		git("config", "user.name", "Fixture");
		git("config", "user.email", "fixture@example.com");
		git("config", "core.hooksPath", "/dev/null");
		git("config", "commit.gpgsign", "false");
		git("config", "tag.gpgsign", "false");
		const base = commit("packages/cli/main.ts");
		git("tag", "cli-v1.2.9");
		git("tag", "-am", "release", "cli-v1.2.10");
		const docsOnly = commit(".changeset/README.md");
		const note = commit(".changeset/a-change.md");
		const code = commit("packages/cli/runner.ts");
		git("tag", "cli-v2.0.0-beta.1");
		mainAt(note);
		expect(planCliRelease(cwd, base)).toBeNull();
		expect(planCliRelease(cwd, docsOnly)).toBeNull();
		expect(planCliRelease(cwd, note)).toEqual({
			sourceSha: note,
			previousTag: "cli-v1.2.10",
			tag: "cli-v1.2.11",
			version: "1.2.11",
		});
		expect(() => planCliRelease(cwd, code)).toThrow("not on origin/main");

		mainAt(code);
		git("tag", "cli-v1.2.11", note);
		expect(planCliRelease(cwd, docsOnly)).toBeNull();
		expect(planCliRelease(cwd, note)).toBeNull();
		expect(planCliRelease(cwd, code)?.tag).toBe("cli-v1.2.12");
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});

test("counts changes in workspace packages the CLI bundles", () => {
	const cwd = mkdtempSync(join(tmpdir(), "cli-release-deps-"));
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: detachedGitEnv(),
		}).trim();
	const write = (file: string, text: string) => {
		const path = join(cwd, file);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, text);
	};
	const pkg = (name: string, deps: string[]) =>
		JSON.stringify({
			name,
			dependencies: Object.fromEntries(deps.map((d) => [d, "workspace:*"])),
		});
	try {
		git("init", "-q", "--initial-branch=main");
		git("config", "user.name", "Fixture");
		git("config", "user.email", "fixture@example.com");
		git("config", "core.hooksPath", "/dev/null");
		git("config", "commit.gpgsign", "false");
		git("config", "tag.gpgsign", "false");
		write(
			"packages/cli/package.json",
			pkg("@tedix/cli", ["@tedix/api-contract"]),
		);
		write(
			"packages/api-contract/package.json",
			pkg("@tedix/api-contract", ["@tedix/leaf"]),
		);
		write("packages/leaf/package.json", pkg("@tedix/leaf", []));
		write("packages/other/package.json", pkg("@tedix/other", []));
		git("add", "-A");
		git("commit", "-qm", "base");
		const base = git("rev-parse", "HEAD");
		git("tag", "cli-v1.0.0");
		const commit = (file: string) => {
			write(file, file);
			git("add", "--", file);
			git("commit", "-qm", file);
			return git("rev-parse", "HEAD");
		};
		expect(cliBundledPaths(cwd)).toEqual([
			"packages/api-contract/",
			"packages/cli/",
			"packages/leaf/",
		]);
		const other = commit("packages/other/x.ts");
		git("update-ref", "refs/remotes/origin/main", other);
		expect(planCliRelease(cwd, other)).toBeNull();
		const contract = commit("packages/api-contract/src/x.ts");
		git("update-ref", "refs/remotes/origin/main", contract);
		expect(planCliRelease(cwd, contract)?.tag).toBe("cli-v1.0.1");
		expect(base).not.toBe(contract);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
