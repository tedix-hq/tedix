import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { gitOutput } from "./lane-git";

/**
 * Marks a checkout a tedi worked in without approval for each step. The
 * sandbox held its commands, so the runner must not undo that by starting the
 * checkout's own scripts with the owner's rights: it installs nothing there,
 * runs no push from there and gives the next run a new checkout. A commit is
 * published from another checkout, by code of origin/main (assigned-publish.ts).
 * The mark lies in the checkout's Git folder, which the sandbox cannot write.
 */
const MARK = "tedix-own-checkout";

export const markOwnCheckout = (gitFolder: string) =>
	writeFile(join(gitFolder, MARK), "", { mode: 0o600 });

export async function isOwnCheckout(repo: string): Promise<boolean> {
	if (!existsSync(join(repo, ".git"))) return false;
	return existsSync(
		resolve(repo, await gitOutput(repo, ["rev-parse", "--git-path", MARK])),
	);
}
