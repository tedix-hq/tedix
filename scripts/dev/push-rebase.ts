import { existsSync, lstatSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { GIT_TIMEOUT_MS, runBounded, TIMED_OUT } from "./push-timeout.ts";

export const OFFICE_EDITORS = ["doc", "sheet", "slides"] as const;

export function officeEditorGateName(editor: (typeof OFFICE_EDITORS)[number]) {
	return `office editor client matches its sources (${editor})`;
}

// The committed clients bundle OS gadget code and shared packages.
export function isOfficeEditorInput(file: string) {
	return (
		file === "bun.lock" ||
		file.startsWith("apps/os/") ||
		/^packages\/[^/]+\/src\//.test(file)
	);
}

/** Written by `apps/os` `<editor>:generate`; never edited by hand. */
export const EDITOR_BUILDS = [
	"packages/api-contract/src/assets/office-editor-client-shas.json",
	"packages/api-contract/src/blueprints/docs/doc-client.v3.generated.json",
	"packages/api-contract/src/blueprints/sheets/sheet-client.v3.generated.json",
	"packages/api-contract/src/blueprints/slides/slides-client.v2.generated.json",
];

/**
 * The conflicted files, when both sides changed each of them and all of them
 * are editor builds: those can be rebuilt from the merged sources. Null for
 * any other conflict. `listing` is `git ls-files --unmerged -z`.
 */
export function conflictingEditorBuilds(listing: string): string[] | null {
	const stages = new Map<string, number>();
	for (const entry of listing.split("\0").filter(Boolean)) {
		const path = entry.slice(entry.indexOf("\t") + 1);
		stages.set(path, (stages.get(path) ?? 0) + 1);
	}
	const paths = [...stages.keys()];
	return paths.length &&
		paths.every(
			(path) => EDITOR_BUILDS.includes(path) && stages.get(path) === 3,
		)
		? paths
		: null;
}

/**
 * - "regenerate": rebased, keeping main's copy of editor builds that both
 *   sides changed; they must be rebuilt before the push.
 * - "timed-out": the rebase was killed and the checkout is back where it was.
 * - "unrestored": it was killed and the checkout could not be put back, so a
 *   retry would start from a half-finished rebase.
 */
export type RebaseResult =
	| "ready"
	| "regenerate"
	| "conflict"
	| "timed-out"
	| "unrestored";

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

	// A resolved commit already passed its hooks; keep its message as is.
	const step = (args: string[]) =>
		runBounded(["git", "-c", "core.hooksPath=/dev/null", ...args], timeoutMs, {
			encoding: "utf8",
			stdio: "inherit",
			env: { ...process.env, GIT_EDITOR: "true" },
		});
	let rebase = runBounded(["git", "rebase", "origin/main"], timeoutMs, {
		encoding: "utf8",
		stdio: "inherit",
	});
	let regenerate = false;
	while (rebase.status !== 0 && rebase.status !== TIMED_OUT) {
		const builds = conflictingEditorBuilds(
			git(["-C", root, "ls-files", "--unmerged", "-z"]).out,
		);
		// In a rebase, HEAD is main plus the commits replayed so far.
		if (!builds || !git(["-C", root, "checkout", "HEAD", "--", ...builds]).ok)
			break;
		regenerate = true;
		const empty = git(["diff", "--cached", "--quiet"]).ok;
		rebase = step(["rebase", empty ? "--skip" : "--continue"]);
	}
	if (rebase.status === 0) return regenerate ? "regenerate" : "ready";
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
