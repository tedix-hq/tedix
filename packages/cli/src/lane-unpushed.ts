import { existsSync } from "node:fs";
import { join } from "node:path";
import { LANE_MAIN_REF, runGit } from "./lane-git";

/** A stale remote ref may retain extra commits, but must never lose one. */
export async function unpushedLaneCommits(
	repo: string,
	main = LANE_MAIN_REF,
): Promise<string[]> {
	// Git otherwise searches parent folders and can report their entire history.
	if (!existsSync(join(repo, ".git"))) return [];
	const stdout = await runGit(["-C", repo, "rev-list", "HEAD", "--not", main], {
		timeout: 10_000,
	});
	return stdout.trim() ? stdout.trim().split("\n") : [];
}
