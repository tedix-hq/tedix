import { existsSync, lstatSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { GIT_TIMEOUT_MS, runBounded, TIMED_OUT } from "./push-timeout";

/**
 * - "timed-out": the rebase was killed and the checkout is back where it was.
 * - "unrestored": it was killed and the checkout could not be put back, so a
 *   retry would start from a half-finished rebase.
 */
export type RebaseResult = "ready" | "conflict" | "timed-out" | "unrestored";

function git(args: string[]) {
	const result = runBounded(["git", ...args], GIT_TIMEOUT_MS, {
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
	});
	return { ok: result.status === 0, out: result.stdout ?? "" };
}

const present = (path: string) =>
	lstatSync(path, { throwIfNoEntry: false }) !== undefined;

/** Rebases this checkout onto origin/main, or leaves it as it found it. */
export function rebaseOntoMain(timeoutMs: number): RebaseResult {
	const position = () =>
		git(["rev-parse", "HEAD"]).out + git(["symbolic-ref", "-q", "HEAD"]).out;
	const gitPath = (name: string) =>
		resolve(git(["rev-parse", "--git-path", name]).out.trim());
	const root = git(["rev-parse", "--show-toplevel"]).out.trim();
	const before = position();
	const indexLock = gitPath("index.lock");
	const wasLocked = existsSync(indexLock);
	const incoming = git([
		"diff",
		"--name-only",
		"--no-renames",
		"--diff-filter=A",
		"-z",
		"HEAD",
		"origin/main",
	]);
	const absent = incoming.out
		.split("\0")
		.filter((path) => path && !present(join(root, path)));

	const rebase = runBounded(["git", "rebase", "origin/main"], timeoutMs, {
		encoding: "utf8",
		stdio: "inherit",
	});
	if (rebase.status === 0) return "ready";
	const timedOut = rebase.status === TIMED_OUT;
	// A killed Git leaves its index lock behind, and the abort needs it.
	if (timedOut && !wasLocked) rmSync(indexLock, { force: true });
	git(["rebase", "--abort"]);
	if (!timedOut) return "conflict";
	const restored =
		root !== "" &&
		before !== "" &&
		incoming.ok &&
		position() === before &&
		!existsSync(gitPath("rebase-merge")) &&
		!existsSync(gitPath("rebase-apply"));
	if (!restored) return "unrestored";
	// Files main adds that were written before the kill are untracked now, and
	// Git would refuse to overwrite them on the next try.
	for (const path of absent) rmSync(join(root, path), { force: true });
	return "timed-out";
}
