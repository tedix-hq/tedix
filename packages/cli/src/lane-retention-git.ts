import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { detachedGitEnv } from "../../../scripts/oss/git-env";

const gitRun = promisify(execFile);
const GIT_TIMEOUT = 60_000;

export async function git(
	repo: string,
	args: string[],
): Promise<{ ok: boolean; stdout: string; code?: number }> {
	try {
		const { stdout } = await gitRun("git", ["-C", repo, ...args], {
			encoding: "utf8",
			timeout: GIT_TIMEOUT,
			maxBuffer: 64 * 1024 * 1024,
			env: detachedGitEnv(),
		});
		return { ok: true, stdout };
	} catch (error) {
		const failure = error as { code?: number; killed?: boolean };
		return {
			ok: false,
			stdout: "",
			code: failure.killed ? undefined : failure.code,
		};
	}
}

/** Runs one Git command with `input` on stdin. */
function gitWithInput(
	repo: string,
	args: string[],
	input: string,
): Promise<boolean> {
	return new Promise((done) => {
		const child = execFile(
			"git",
			["-C", repo, ...args],
			{ timeout: GIT_TIMEOUT, env: detachedGitEnv() },
			(error) => done(!error),
		);
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
	});
}

/**
 * Deletes the `refs/lane-evicted/*` restore points of one source repository
 * whose snapshot commit is older than `keepMs` and reachable from
 * origin/main, in one batched `update-ref`
 * that names each ref's expected value. Returns how many refs it deleted, or
 * would delete when `apply` is false. A ref that is not a commit is kept.
 */
export async function pruneEvictedRefs(
	source: string,
	now: number,
	keepMs: number,
	apply: boolean,
): Promise<number> {
	const listed = await git(source, [
		"for-each-ref",
		"--merged=refs/remotes/origin/main",
		"--format=%(objectname) %(committerdate:unix) %(refname)",
		"refs/lane-evicted/",
	]);
	if (!listed.ok) return 0;
	const expired: { sha: string; ref: string }[] = [];
	for (const line of listed.stdout.split("\n")) {
		const [sha, seconds, ...name] = line.split(" ");
		const committed = Number(seconds);
		if (!sha || !seconds || !Number.isFinite(committed) || !name.length)
			continue;
		if (now - committed * 1000 < keepMs) continue;
		expired.push({ sha, ref: name.join(" ") });
	}
	if (!expired.length || !apply) return expired.length;
	const script = `start\n${expired.map(({ sha, ref }) => `delete ${ref} ${sha}\n`).join("")}commit\n`;
	return (await gitWithInput(source, ["update-ref", "--stdin"], script))
		? expired.length
		: 0;
}
