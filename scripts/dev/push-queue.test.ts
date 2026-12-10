import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sharesHistoryWithMain, tryAcquire } from "./push-queue";

const tmp = () => mkdtempSync(join(tmpdir(), "push-queue-"));

describe("push queue lock", () => {
	test("first caller takes the lock; a second is refused while the holder lives", () => {
		const file = join(tmp(), "lock");
		expect(tryAcquire(file, 1000, () => true)).toBe(true);
		expect(JSON.parse(readFileSync(file, "utf8")).pid).toBe(process.pid);
		expect(tryAcquire(file, 2000, () => true)).toBe(false);
	});
});

describe("a checkout from before main's history was replaced", () => {
	test("shares no history with main, so the push stops before any rebase", () => {
		const cwd = mkdtempSync(join(tmpdir(), "push-replaced-"));
		const git = (...args: string[]) =>
			execFileSync(
				"git",
				["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
				{ cwd, encoding: "utf8" },
			).trim();
		git("init", "--quiet");
		writeFileSync(join(cwd, "file.txt"), "old\n");
		git("add", "file.txt");
		git("commit", "--quiet", "-m", "old history");
		git("update-ref", "refs/remotes/origin/main", "HEAD");
		expect(sharesHistoryWithMain(cwd)).toBe(true);
		// The same tree as a new root commit: what a history rewrite leaves.
		const rewritten = git("commit-tree", "HEAD^{tree}", "-m", "new history");
		git("update-ref", "refs/remotes/origin/main", rewritten);
		expect(sharesHistoryWithMain(cwd)).toBe(false);
	});
});
