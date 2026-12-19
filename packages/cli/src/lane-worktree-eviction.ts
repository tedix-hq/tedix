import { execFile } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { gitOutput, gitSucceeds, LANE_MAIN_REF } from "./lane-git";

/** Where the work of an evicted checkout is saved in the source repository. */
export function evictedLaneRef(destination: string): string {
	return `refs/lane-evicted/${basename(dirname(destination))}/${basename(destination)}`;
}

export async function evictedLaneWork(
	source: string,
	destination: string,
): Promise<string | undefined> {
	const ref = evictedLaneRef(destination);
	return (await gitSucceeds(source, [
		"rev-parse",
		"--verify",
		"--quiet",
		`${ref}^{commit}`,
	]))
		? ref
		: undefined;
}

const EVICTION_IDENTITY = [
	"-c",
	"user.name=Tedix runner",
	"-c",
	"user.email=runner@tedix.invalid",
	"-c",
	"commit.gpgsign=false",
];

/**
 * Saves the files of a folder that lost its Git registration as one snapshot
 * commit on top of `origin/main`, under the same ref an evicted checkout uses.
 * A half-made checkout holds nothing but files `origin/main` already has, and
 * then no ref is written. False means the files could not be saved.
 */
export async function saveLostCheckout(
	source: string,
	destination: string,
): Promise<boolean> {
	const scratch = mkdtempSync(join(tmpdir(), "tedix-lane-evict-"));
	try {
		const gitDir = await gitOutput(source, ["rev-parse", "--absolute-git-dir"]);
		const git = async (args: string[]) =>
			(
				await promisify(execFile)(
					"git",
					[
						...EVICTION_IDENTITY,
						`--git-dir=${gitDir}`,
						`--work-tree=${destination}`,
						...args,
					],
					{
						cwd: destination,
						encoding: "utf8",
						timeout: 5 * 60_000,
						maxBuffer: 64 * 1024 * 1024,
						env: { ...process.env, GIT_INDEX_FILE: join(scratch, "index") },
					},
				)
			).stdout.trim();
		await git(["read-tree", LANE_MAIN_REF]);
		await git(["add", "--all"]);
		// Missing files alone are a deletion in progress or a checkout that
		// never finished: nothing a commit could bring back.
		if (
			!(await git([
				"diff-index",
				"--cached",
				"--name-only",
				"--diff-filter=d",
				LANE_MAIN_REF,
			]))
		)
			return true;
		const commit = await git([
			"commit-tree",
			await git(["write-tree"]),
			"-p",
			LANE_MAIN_REF,
			"-m",
			"Evicted checkout snapshot",
		]);
		await git(["update-ref", evictedLaneRef(destination), commit]);
		return true;
	} catch {
		return false;
	} finally {
		await rm(scratch, { recursive: true, force: true });
	}
}

/** Saves the registered checkout's commits and returns a reason on failure. */
export async function saveRegisteredCheckout(
	source: string,
	destination: string,
	snapshotChanges: boolean,
	run: (
		repo: string,
		args: string[],
	) => Promise<{ stdout: string } | undefined>,
): Promise<string | undefined> {
	// Ignored files such as generated local config count as changes but
	// `add` stages none of them; with nothing staged there is no commit to make.
	if (
		snapshotChanges &&
		(!(await run(destination, [
			"add",
			"--all",
			"--",
			".",
			":(exclude,glob)**/node_modules/**",
		])) ||
			(!(await run(destination, ["diff", "--cached", "--quiet"])) &&
				!(await run(destination, [
					...EVICTION_IDENTITY,
					"commit",
					"--no-verify",
					"--quiet",
					"--message",
					"Evicted checkout snapshot",
				]))))
	)
		return "snapshot commit failed";

	const saved = await run(destination, ["rev-parse", "HEAD"]);
	if (
		!saved ||
		!(await run(source, [
			"update-ref",
			evictedLaneRef(destination),
			saved.stdout.trim(),
		]))
	)
		return "saving the work as a Git ref failed";
}
