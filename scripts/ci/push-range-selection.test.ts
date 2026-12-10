import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	pushesToCanonicalRepo,
	selectPushRangeFiles,
} from "./push-range-selection.mjs";
import { detachedGitEnv } from "../oss/git-env";

function git(repo: string, args: string[]) {
	const result = Bun.spawnSync(["git", ...args], {
		cwd: repo,
		env: detachedGitEnv(),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) throw new Error(result.stderr.toString().trim());
	return result.stdout.toString().trim();
}

function commit(repo: string, subject: string) {
	git(repo, [
		"-c",
		"user.name=Tedix Test",
		"-c",
		"user.email=test@tedix.invalid",
		"commit",
		"-m",
		subject,
	]);
	return git(repo, ["rev-parse", "HEAD"]);
}

function writeAndCommit(repo: string, file: string) {
	writeFileSync(join(repo, file), `${file}\n`);
	git(repo, ["add", file]);
	return commit(repo, "add fixture file");
}

function repository() {
	const path = mkdtempSync(join(tmpdir(), "tedix-push-ranges-"));
	git(path, ["init", "-b", "main"]);
	const base = writeAndCommit(path, "baseline.txt");
	git(path, ["update-ref", "refs/remotes/origin/main", base]);
	return { base, path };
}

describe("selectPushRangeFiles", () => {
	test("refuses an invalid explicit revision instead of returning no files", () => {
		const { path } = repository();
		expect(() =>
			selectPushRangeFiles(path, [{ base: "not-a-revision", head: "HEAD" }]),
		).toThrow("invalid --base revision not-a-revision");
	});

	test("unions all pushed ranges and preserves unusual filenames", () => {
		const { base, path } = repository();
		const mainHead = writeAndCommit(path, "main.ts");
		git(path, ["checkout", "-q", "-b", "other", base]);
		writeAndCommit(path, " leading.ts");
		writeAndCommit(path, "trailing.ts ");
		writeAndCommit(path, "line\nbreak.ts");
		const otherHead = writeAndCommit(path, "unicode-✓.ts");

		expect(
			selectPushRangeFiles(path, [
				{ base, head: mainHead },
				{ base, head: otherHead },
			]),
		).toEqual([
			" leading.ts",
			"line\nbreak.ts",
			"main.ts",
			"trailing.ts ",
			"unicode-✓.ts",
		]);
	});
});

describe("pushesToCanonicalRepo", () => {
	test("requires private rules only for the canonical repository", () => {
		for (const url of [
			"https://github.com/tedix-hq/tedix.git",
			"https://github.com/tedix-hq/tedix",
			"git@github.com:tedix-hq/tedix.git",
			"ssh://git@github.com/tedix-hq/tedix.git",
		]) {
			expect(pushesToCanonicalRepo(url)).toBe(true);
		}
		for (const url of [
			"https://github.com/someone/tedix.git",
			"git@github.com:tedix-hq/tedix-cloud-ops.git",
			"",
			undefined,
		]) {
			expect(pushesToCanonicalRepo(url)).toBe(false);
		}
	});
});
