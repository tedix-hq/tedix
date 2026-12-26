import { existsSync, mkdtempSync } from "node:fs";
import { copyFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import {
	gitOutput,
	gitSucceeds,
	LANE_MAIN_REF,
	runGit,
	sharesHistoryWithMain,
} from "./lane-git";
import { RUN_CHECKOUT_NAME } from "./lane-worktree";
import { evictedLaneRef, EVICTION_IDENTITY } from "./lane-worktree-eviction";
import { beingPrepared, canonicalPath } from "./lane-worktree-registration";

/** The runner's own Git must start no program a checkout's files name. */
const PLAIN_GIT = [
	"-c",
	"core.hooksPath=/dev/null",
	"-c",
	"core.fsmonitor=false",
];
/** The brief names this many saved states; more would only repeat older ones. */
const NAMED_REFS = 3;

/**
 * Saves a checkout's commits and uncommitted files under the ref an evicted
 * checkout uses, and changes nothing in the checkout itself. Returns the ref,
 * or undefined when `origin/main` already has everything.
 */
export async function saveCheckoutWork(
	checkout: string,
): Promise<string | undefined> {
	const head = await gitOutput(checkout, ["rev-parse", "HEAD"]);
	const scratch = mkdtempSync(join(tmpdir(), "tedix-lane-save-"));
	try {
		const index = join(scratch, "index");
		const git = async (args: string[]) =>
			(
				await runGit(
					["-C", checkout, ...PLAIN_GIT, ...EVICTION_IDENTITY, ...args],
					{
						timeout: 5 * 60_000,
						maxBuffer: 64 * 1024 * 1024,
						env: { ...detachedGitEnv(), GIT_INDEX_FILE: index },
					},
				)
			).trim();
		// The checkout's own index knows which files are unchanged, so Git reads
		// only the others. The copy keeps its lock and staged files untouched.
		await copyFile(
			await gitOutput(checkout, [
				"rev-parse",
				"--path-format=absolute",
				"--git-path",
				"index",
			]),
			index,
		).catch(() => git(["read-tree", head]));
		await git(["add", "--all", "--", ".", ":(exclude,glob)**/node_modules/**"]);
		const tree = await git(["write-tree"]);
		const changed = tree !== (await git(["rev-parse", `${head}^{tree}`]));
		if (
			!changed &&
			(await gitSucceeds(checkout, [
				"merge-base",
				"--is-ancestor",
				head,
				LANE_MAIN_REF,
			]))
		)
			return;
		const ref = evictedLaneRef(checkout);
		await git([
			"update-ref",
			ref,
			changed
				? await git([
						"commit-tree",
						tree,
						"-p",
						head,
						"-m",
						"Uncommitted files of an earlier run",
					])
				: head,
		]);
		return ref;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/**
 * The checkouts of this Work that Git knows, in the folders of every runner
 * that uses this repository. Each executor's runner has its own folder, and a
 * retry often moves to another one.
 */
export async function workCheckouts(
	source: string,
	itemId: string,
): Promise<string[]> {
	const listed = await gitOutput(source, [
		"worktree",
		"list",
		"--porcelain",
		"-z",
	]).catch(() => "");
	return listed
		.split("\0\0")
		.map((entry) => entry.split("\0"))
		.filter(
			(lines) => !beingPrepared(lines.find((line) => /^locked /.test(line))),
		)
		.map((lines) => lines[0]?.slice("worktree ".length) ?? "")
		.filter(
			(path) =>
				basename(dirname(path)).startsWith(`${itemId}-`) &&
				RUN_CHECKOUT_NAME.test(basename(path)) &&
				existsSync(join(path, ".git")),
		);
}

/**
 * Saves what earlier runs of this Work left in checkouts the next run does not
 * get, and lists what is saved for the Work and missing on `origin/main`,
 * newest first. A receipt names only the latest checkout, so an older one with
 * unfinished files is found by its folder.
 *
 * `last` is the checkout of the run before this one. Its work comes first: that
 * run may have continued in the checkout of an older Work revision. The rest
 * follow by revision and checkout number, not by commit date, because saving an
 * old checkout again just now gives it the newest date.
 */
export async function savedWorkOf(
	source: string,
	checkouts: string[],
	itemId: string,
	{
		skip,
		last,
		log,
	}: {
		skip: string[];
		last?: string;
		log: (event: string, detail: string) => void;
	},
): Promise<Array<{ ref: string; commit: string }>> {
	const skipped = new Set(skip.map(canonicalPath));
	for (const checkout of checkouts) {
		if (skipped.has(canonicalPath(checkout))) continue;
		try {
			// Work on a replaced main history is never brought over.
			if (!(await sharesHistoryWithMain(checkout))) continue;
			const ref = await saveCheckoutWork(checkout);
			if (ref)
				log("run-work-saved", `The work in ${checkout} is saved as ${ref}`);
		} catch (error) {
			log(
				"run-work-save-failed",
				`The work in ${checkout} could not be saved as a Git ref and stays only there: ${String(error).slice(0, 300)}`,
			);
		}
	}
	const skippedRefs = new Set(skip.map(evictedLaneRef));
	const listed = await gitOutput(source, [
		"for-each-ref",
		"--sort=-version:refname",
		"--format=%(refname) %(objectname)",
		`refs/lane-evicted/${itemId}-*/*`,
	]).catch(() => "");
	const lastRef = last && evictedLaneRef(last);
	const refs = listed
		.split("\n")
		.filter(Boolean)
		.map((line) => line.split(" ") as [string, string])
		.sort(([a], [b]) => Number(b === lastRef) - Number(a === lastRef));
	const saved: Array<{ ref: string; commit: string }> = [];
	for (const [ref, commit] of refs) {
		if (saved.length === NAMED_REFS) break;
		// Commits handed to a review are named by that review.
		if (!RUN_CHECKOUT_NAME.test(basename(ref)) || skippedRefs.has(ref))
			continue;
		if (
			(await gitSucceeds(source, [
				"merge-base",
				"--is-ancestor",
				commit,
				LANE_MAIN_REF,
			])) ||
			!(await gitSucceeds(source, ["merge-base", commit, LANE_MAIN_REF]))
		)
			continue;
		saved.push({ ref, commit });
	}
	return saved;
}

export async function retainedWorkBrief(repo: string) {
	const [files, commits] = await Promise.all([
		gitOutput(repo, [
			...PLAIN_GIT,
			"--no-optional-locks",
			"status",
			"--porcelain",
			"--untracked-files=normal",
		]).catch(() => ""),
		gitOutput(repo, ["rev-list", "-1", "origin/main..HEAD"]).catch(() => ""),
	]);
	if (!files && !commits) return "";
	return `An earlier run left unfinished work in this checkout. Inspect it before editing and decide what still applies.\n${files ? "git status --short --untracked-files=all\ngit diff --cached\ngit diff\n" : ""}${commits ? "git diff origin/main...HEAD\n" : ""}\n`;
}

export function savedWorkBrief(saved: Array<{ ref: string; commit: string }>) {
	if (!saved.length) return "";
	const snapshots = saved.map(
		({ ref, commit }) =>
			`${ref} (commit ${commit})\ngit diff origin/main...${commit}`,
	);
	return `Earlier runs of this Work left unfinished changes in this repository. A snapshot can include both commits and uncommitted files. Inspect each diff before editing and decide what still applies to current main. Saved snapshots${saved.length > 1 ? ", newest first" : ""}: ${snapshots.join("\n")}\n\n`;
}
