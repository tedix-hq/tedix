import { heavyCommand } from "./utility-clamp";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { selfCommand } from "./shared";

export const SEED_JOB_ENV = "TEDIX_INTERNAL_DEPENDENCY_SEED_JOB";

const JOBS = ["restore", "save", "save-nested", "recycle"] as const;
export type DependencySeedJob = (typeof JOBS)[number];

/**
 * Cloning or moving a checkout's dependency folders is synchronous file-system
 * work: one `clonefile(2)` of `node_modules` blocked a dispatcher's event loop
 * for 2 to 5 s on an idle Mac and far longer under load. The dispatcher then
 * could not finish the Git commands that held the shared worktree lock, so
 * waiting checkouts saw lock waits of up to 20 minutes. Run it in its own
 * process so the event loop keeps serving them.
 */
export async function runDependencySeedJob(
	job: DependencySeedJob,
	repo: string,
	configDir: string,
): Promise<number> {
	const [command, prefix] = selfCommand();
	const { stdout } = await promisify(execFile)(
		...heavyCommand(command, [...prefix, job, repo, configDir]),
		{
			env: { ...process.env, [SEED_JOB_ENV]: "1" },
			encoding: "utf8",
			timeout: 10 * 60_000,
			maxBuffer: 1024 * 1024,
		},
	);
	return Number(stdout.trim().split("\n").pop()) || 0;
}

/** The child side: runs one job and prints how many install roots it changed. */
export async function serveDependencySeedJob(args: string[]): Promise<void> {
	const [job, repo, configDir] = args;
	if (!JOBS.includes(job as DependencySeedJob) || !repo || !configDir)
		throw new Error("Unknown dependency seed job");
	const seeds = await import("./lane-dependency-seed");
	const count =
		job === "restore"
			? seeds.restoreDependencySeeds(repo, configDir)
			: job === "recycle"
				? seeds.recycleDependencyFolders(repo, configDir)
				: seeds.saveDependencySeeds(repo, configDir, job === "save-nested");
	console.log(count);
}
