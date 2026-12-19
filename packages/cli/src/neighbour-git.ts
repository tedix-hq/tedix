import { execFileSync } from "node:child_process";

export type GitRunner = (args: string[]) => string;

/** The local revisions passed to `git log`. */
export interface Scan {
	hasHead: boolean;
	remoteRefs: string[];
	revs: string[];
}

export function gitRunner(cwd: string): GitRunner {
	return (args) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			timeout: args[0] === "fetch" ? 30_000 : 10_000,
			killSignal: "SIGKILL",
			maxBuffer: 64 * 1024 * 1024,
			stdio: ["ignore", "pipe", "pipe"],
		});
}

export function changedPaths(run: GitRunner): string[] {
	try {
		const tracked = run(["diff", "--name-only", "HEAD"]);
		const untracked = run(["ls-files", "--others", "--exclude-standard"]);
		return [...tracked.split("\n"), ...untracked.split("\n")]
			.map((line) => line.trim())
			.filter(Boolean);
	} catch {
		return [];
	}
}

/**
 * Scan local HEAD and every remote-tracking ref without fetching. Git dedupes
 * commits reachable from several refs. Either source can be absent.
 */
export function resolveScan(run: GitRunner): Scan {
	let hasHead = false;
	try {
		run(["rev-parse", "--verify", "--quiet", "HEAD"]);
		hasHead = true;
	} catch {
		hasHead = false;
	}
	let remoteRefs: string[] = [];
	try {
		remoteRefs = run(["for-each-ref", "--format=%(refname)", "refs/remotes/"])
			.split("\n")
			.map((line) => line.trim())
			.filter(Boolean);
	} catch {
		remoteRefs = [];
	}
	const revs: string[] = [];
	if (hasHead) revs.push("HEAD");
	if (remoteRefs.length > 0) revs.push("--remotes");
	return { hasHead, remoteRefs, revs };
}

/** State which history was read, independently of whether it records agents. */
export function coverageNote(scan: Scan): string {
	if (scan.revs.length === 0) {
		return "Coverage: NOTHING scanned — this checkout has no commits and no remote-tracking refs.";
	}
	if (scan.remoteRefs.length === 0) {
		return "Coverage: REDUCED — read local history only. No remote-tracking ref exists here, so a commit another session has already pushed is invisible to this scan. `git fetch` (or --fetch) widens it.";
	}
	const count = scan.remoteRefs.length;
	return `Coverage: read local HEAD plus ${count} remote-tracking ref${
		count === 1 ? "" : "s"
	} as of your last fetch; anything pushed since then is invisible until you fetch.`;
}
