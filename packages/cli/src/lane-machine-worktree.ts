import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { laneCommand } from "./lane-command";

/** Where the commits of a removed workspace stay reachable. */
const RESCUE_REF = "refs/tedix/machine-workspaces";

export function machineWorktree(
	checkout: string,
	mainCommit: () => Promise<string>,
	env: NodeJS.ProcessEnv,
) {
	const git = (args: string[], timeout = 30_000) =>
		laneCommand("git", ["-C", checkout, ...args], {
			timeout,
			env: { ...env, GIT_TERMINAL_PROMPT: "0" },
		});

	return {
		async baseCommit(base?: string): Promise<string> {
			const main = await mainCommit();
			if (base === undefined) return main;
			const found = await git([
				"rev-parse",
				"--verify",
				"--quiet",
				`${base}^{commit}`,
			]);
			if (found.status !== 0 || !found.stdout.trim())
				throw new Error(`This machine knows no commit ${base}`);
			return found.stdout.trim();
		},

		async add(directory: string, commit: string): Promise<void> {
			const repo = join(directory, "repo");
			await mkdir(directory, { recursive: true, mode: 0o700 });
			// A whole-repository checkout can take minutes.
			const added = await git(
				["worktree", "add", "--quiet", "--detach", repo, commit],
				10 * 60_000,
			);
			if (added.status !== 0) {
				await rm(directory, { recursive: true, force: true });
				await git(["worktree", "prune"]);
				throw new Error(
					`The workspace was not created: ${(added.stderr || added.error?.message || "git worktree add failed").trim().slice(0, 300)}`,
				);
			}
		},

		/** Preserve commits outside main before removing the checkout. */
		async remove(directory: string, id: string): Promise<string | undefined> {
			const repo = join(directory, "repo");
			let rescueRef: string | undefined;
			const head = await laneCommand("git", ["-C", repo, "rev-parse", "HEAD"], {
				timeout: 10_000,
				env,
			});
			const commit = head.stdout.trim();
			if (head.status === 0 && commit) {
				const onMain = await git([
					"merge-base",
					"--is-ancestor",
					commit,
					await mainCommit().catch(() => "refs/remotes/origin/main"),
				]);
				if (onMain.status !== 0) {
					rescueRef = `${RESCUE_REF}/${id}`;
					await git(["update-ref", rescueRef, commit]);
				}
			}
			await git(["worktree", "remove", "--force", repo], 60_000);
			await rm(directory, { recursive: true, force: true });
			await git(["worktree", "prune"]);
			return rescueRef;
		},
	};
}
