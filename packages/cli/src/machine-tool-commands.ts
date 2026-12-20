import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";

const FETCH_INTERVAL_MS = 60_000;
/**
 * The runner's own copy of main. A ref of its own, so refreshing it never
 * contends with the fetch that prepares a run's checkout.
 */
const MAIN_REF = "refs/tedix/machine-tools/main";

type CommandResult = Awaited<ReturnType<typeof laneCommand>>;

export function failure(what: string, result: CommandResult): Error {
	if (result.error?.code === "ETIMEDOUT")
		return new Error(`${what} did not finish in time`);
	if (result.error?.code === "ENOENT")
		return new Error(`${what} needs a program this machine does not have`);
	return new Error(
		`${what} failed: ${(result.stderr || result.error?.message || `exit ${result.status}`).trim().slice(0, 400)}`,
	);
}

export const overflowed = (result: CommandResult) =>
	result.error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

export function machineToolCommands(checkout: string, env: NodeJS.ProcessEnv) {
	const base = laneChildEnv(env);
	const gitEnv = {
		...base,
		GIT_LITERAL_PATHSPECS: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_OPTIONAL_LOCKS: "0",
	};
	const ghEnv = { ...base, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" };
	type CommandOptions = {
		timeout?: number;
		maxBuffer?: number;
		signal?: AbortSignal;
	};
	const git = (
		args: string[],
		{
			timeout = 20_000,
			maxBuffer = 16 * 1024 * 1024,
			directory = checkout,
			signal,
		}: CommandOptions & { directory?: string } = {},
	) =>
		laneCommand("git", ["-C", directory, ...args], {
			timeout,
			maxBuffer,
			signal,
			env: gitEnv,
		});
	const gh = (
		args: string[],
		{
			timeout = 30_000,
			maxBuffer = 64 * 1024 * 1024,
			signal,
		}: CommandOptions = {},
	) =>
		laneCommand("gh", args, {
			cwd: checkout,
			timeout,
			maxBuffer,
			signal,
			env: ghEnv,
		});

	let fetchedAt = Number.NEGATIVE_INFINITY;
	let fetching: Promise<void> | undefined;
	let fetched = false;
	/** The commit main points at, refreshed at most once a minute. */
	async function mainCommit(): Promise<string> {
		if (Date.now() - fetchedAt >= FETCH_INTERVAL_MS && !fetching) {
			fetchedAt = Date.now();
			fetching = git(
				["fetch", "--no-tags", "origin", `+refs/heads/main:${MAIN_REF}`],
				{ timeout: 60_000 },
			)
				.then((result) => {
					fetched = result.status === 0;
				})
				.finally(() => {
					fetching = undefined;
				});
		}
		await fetching;
		const readRef = async (ref: string) => {
			const found = await git(
				["rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
				{ timeout: 3_000 },
			);
			if (found.status === 0) return found.stdout.trim();
		};
		const machine = await readRef(MAIN_REF);
		if (machine && fetched) return machine;
		const origin = await readRef("refs/remotes/origin/main");
		// A run's fetch can advance origin/main even if our own refresh fails.
		if (machine && origin && machine !== origin) {
			const ancestor = await git(
				["merge-base", "--is-ancestor", machine, origin],
				{
					timeout: 3_000,
				},
			);
			if (ancestor.status === 0) return origin;
		}
		const local = machine || origin;
		if (local) return local;
		throw new Error("This machine's checkout has no copy of main yet");
	}

	async function resolveCommit(sha: string, label: string): Promise<string> {
		const resolved = await git([
			"rev-parse",
			"--verify",
			"--quiet",
			"--end-of-options",
			`${sha.toLowerCase()}^{commit}`,
		]);
		if (resolved.status !== 0)
			throw new Error(`The ${label} commit ${sha} could not be resolved`);
		return resolved.stdout.trim();
	}

	let repository: string | undefined;
	/** `owner/name` of the checkout's `origin` remote. */
	async function repositoryName(signal?: AbortSignal): Promise<string> {
		if (repository) return repository;
		const remote = await git(["remote", "get-url", "origin"], { signal });
		const match =
			/github\.com[:/]([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?\/?$/.exec(
				remote.stdout.trim(),
			);
		if (remote.status !== 0 || !match)
			throw new Error("The checkout's origin is not a repository CI can read");
		repository = `${match[1]}/${match[2]}`;
		return repository;
	}

	return { git, gh, ghEnv, mainCommit, resolveCommit, repositoryName };
}
