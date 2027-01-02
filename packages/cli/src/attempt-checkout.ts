import { dlopen } from "bun:ffi";
import { lstat, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { constants, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative } from "node:path";
import * as z from "zod";
import { machineAttemptWorkspace } from "@tedix/api-contract/schemas/machine-grants";
import {
	containerBase,
	needsContainer,
	runInContainer,
} from "./attempt-container";
import {
	collectProgram,
	prepareAttemptGit,
	protectedCheckoutPath,
	readCheckoutGit,
	refreshAttemptGit,
	type SandboxedRun,
	takeAttemptCommit,
} from "./attempt-git";
import { markOwnCheckout } from "./attempt-mark";
import {
	endAttemptProcesses,
	verifyAttemptProcesses,
} from "./attempt-processes";
import {
	attemptPrograms,
	attemptSandbox,
	attemptTemp,
} from "./attempt-sandbox";
import { laneCommand } from "./lane-command";
import { verifyCheckoutCommandStart } from "./lane-machine-command-isolation";
import { runShellCommand } from "./lane-shell-command";

/**
 * The checkout of one Attempt on this machine, and what a tedi may do in it
 * while the Mac owner's "own checkout" switch is on.
 *
 * The runner writes the registration next to the workspace link and keeps its
 * end time at the Attempt's lease. No registration, or one past its end, means
 * no command and no file change, whatever the server handed out. The files in
 * this folder are the runner's; only `tmp` inside it belongs to the tedi.
 */

const REGISTRATION = "attempt.json";
const STEP_LOG = "step-log";
const WATCH_MS = 500;
/** A step in the Attempt's log holds this much of a command. */
const STEP_CHARS = 260;

const RegistrationSchema = z.strictObject({
	attemptId: z.uuid(),
	workItemId: z.string().min(1),
	session: z.string().min(1),
	checkout: z.string().min(1),
	expiresAt: z.number(),
});
export type AttemptRegistration = z.infer<typeof RegistrationSchema>;

const ENDED =
	"This task's Attempt has ended or its checkout is closed; nothing was run";
const LOG_NOT_OPEN =
	"The task's log is not open, so nothing may run without approval";

const attemptDirectory = (configDir: string, id: string) =>
	join(configDir, "machine-workspaces", id);

async function writeWhole(path: string, value: string) {
	// Each write has its own file, so none renames or truncates another's.
	const next = `${path}.${process.pid}.${crypto.randomUUID()}.next`;
	try {
		await writeFile(next, value, { flag: "wx", mode: 0o600 });
		await rename(next, path);
	} catch (error) {
		await rm(next, { force: true }).catch(() => {});
		throw error;
	}
}

const registrationTurns = new Map<string, Promise<unknown>>();
const LOCK_EXCLUSIVE_NONBLOCKING = 2 | 4; // LOCK_EX | LOCK_NB on macOS and Linux
const lockSymbols = {
	flock: { args: ["i32", "i32"], returns: "i32" },
} as const;
let registrationLock: ReturnType<typeof dlopen<typeof lockSymbols>> | undefined;

function ifMissing(error: NodeJS.ErrnoException): undefined {
	if (error.code !== "ENOENT") throw error;
}

async function withRegistrationLock<T>(
	directory: string,
	work: () => Promise<T>,
): Promise<T | undefined> {
	// Lock the directory inode, which survives atomic record replacement and
	// needs no lock file. The kernel releases it even if this process exits.
	const folder = await open(
		directory,
		constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
	).catch(ifMissing);
	if (!folder) return;
	try {
		registrationLock ??= dlopen(
			process.platform === "darwin" ? "libSystem.B.dylib" : "libc.so.6",
			lockSymbols,
		);
		const deadline = performance.now() + 45_000;
		while (
			registrationLock.symbols.flock(folder.fd, LOCK_EXCLUSIVE_NONBLOCKING) !==
			0
		) {
			if (performance.now() >= deadline)
				throw new Error("Timed out waiting for the checkout registration");
			await Bun.sleep(10);
		}
		// A closer may have removed this inode while we waited. A new
		// directory at the same path has its own lock.
		const held = await folder.stat();
		const current = await lstat(directory).catch(ifMissing);
		if (current?.dev === held.dev && current.ino === held.ino)
			return await work();
	} finally {
		await folder.close();
	}
}

/**
 * Keeps requests in order within this process and takes the same lock as
 * other processes before reading or changing the registration.
 */
function inRegistrationTurn<T>(
	directory: string,
	work: () => Promise<T>,
): Promise<T | undefined> {
	const turn = (registrationTurns.get(directory) ?? Promise.resolve()).then(
		() => withRegistrationLock(directory, work),
	);
	const settled = turn
		.catch(() => {})
		.then(() => {
			if (registrationTurns.get(directory) === settled)
				registrationTurns.delete(directory);
		});
	registrationTurns.set(directory, settled);
	return turn;
}

function writeRegistration(
	directory: string,
	registration: AttemptRegistration,
) {
	return writeWhole(
		join(directory, REGISTRATION),
		JSON.stringify(RegistrationSchema.parse(registration)),
	);
}

/** Says which Attempt a workspace belongs to and until when. The runner calls it. */
export async function registerAttemptCheckout(
	configDir: string,
	registration: AttemptRegistration,
) {
	const directory = attemptDirectory(
		configDir,
		machineAttemptWorkspace(registration.attemptId),
	);
	const registered = await inRegistrationTurn(directory, async () => {
		await writeRegistration(directory, registration);
		return true;
	});
	if (!registered) throw new Error(ENDED);
}

/**
 * Moves the end of an open registration to the lease's new end. Between two
 * runners nobody else does, and the tedi goes on working meanwhile. A closed
 * registration stays closed.
 */
export async function extendAttemptCheckout(
	configDir: string,
	attemptId: string,
	expiresAt: number,
) {
	const directory = attemptDirectory(
		configDir,
		machineAttemptWorkspace(attemptId),
	);
	await inRegistrationTurn(directory, async () => {
		const text = await readFile(join(directory, REGISTRATION), "utf8").catch(
			() => undefined,
		);
		if (text === undefined) return;
		const registration = RegistrationSchema.parse(JSON.parse(text));
		if (
			registration.attemptId !== attemptId ||
			registration.expiresAt >= expiresAt
		)
			return;
		await writeRegistration(directory, { ...registration, expiresAt });
	});
}

/** Opens the Attempt's log before the turn starts, preserving any existing steps. */
export async function setAttemptStepLog(
	configDir: string,
	id: string,
	path: string,
) {
	try {
		await writeFile(path, "", { flag: "ax", mode: 0o600 });
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code !== "EEXIST" ||
			!(await lstat(path)).isFile()
		)
			throw error;
	}
	await writeWhole(join(attemptDirectory(configDir, id), STEP_LOG), path);
}

/** Only registration may create the log. All later writes require a regular file. */
export async function appendAttemptStepLog(path: string, text: string) {
	const file = await open(
		path,
		constants.O_WRONLY |
			constants.O_APPEND |
			constants.O_NOFOLLOW |
			constants.O_NONBLOCK,
	).catch((cause) => {
		throw new Error(LOG_NOT_OPEN, { cause });
	});
	try {
		if (!(await file.stat()).isFile()) throw new Error(LOG_NOT_OPEN);
		await file.appendFile(text);
	} finally {
		await file.close();
	}
}

/** Withdraws the registration, stops the sandbox and, on release, removes the workspace. */
export async function endAttemptCheckout(
	configDir: string,
	id: string,
	{ release = false } = {},
) {
	const directory = attemptDirectory(configDir, id);
	const ended = await inRegistrationTurn(directory, async () => {
		if (
			release &&
			!(await lstat(join(directory, "repo")).catch(ifMissing))?.isSymbolicLink()
		)
			return false;
		const path = join(directory, REGISTRATION);
		if (await lstat(path).catch(ifMissing)) {
			await rm(path, { force: true });
			const place = realpathSync(directory);
			// Only a workspace whose sandbox was made can have left something behind.
			if (await lstat(attemptTemp(place)).catch(ifMissing)) {
				await endAttemptProcesses(place);
				// A folder the tedi made unreadable must not keep the rest from going.
				await laneCommand("/bin/chmod", ["-RP", "u+rwX", attemptTemp(place)], {
					timeout: 30_000,
				});
			}
		}
		// A runner can also write a whole registration. Keep it out until
		// the workspace is gone, not just until attempt.json is gone.
		if (release) await rm(directory, { recursive: true, force: true });
		return true;
	});
	return ended ?? false;
}

type RunOptions = Pick<
	Parameters<typeof runShellCommand>[1],
	"timeoutMs" | "signal" | "onStart" | "openOutputLog"
>;

/** The tool process's side: runs a tedi's commands and file changes one at a time. */
export function attemptCheckouts(options: {
	configDir: string;
	env: NodeJS.ProcessEnv;
}) {
	const queues = new Map<string, Promise<unknown>>();
	const proven = new Set<string>();

	/**
	 * One command or change at a time, so nothing of the tedi's runs beside it.
	 * Tedix checked the call when it handed it over. One that waited here since
	 * is checked again, because the owner may have switched this off meanwhile.
	 */
	function inTurn<T>(
		id: string,
		recheck: (() => Promise<void>) | undefined,
		work: () => Promise<T>,
	): Promise<T> {
		const before = queues.get(id);
		const next = async () => {
			if (before && recheck) {
				await live(id);
				await recheck();
			}
			return work();
		};
		const turn = (before ?? Promise.resolve()).then(next, next);
		const settled = turn
			.catch(() => {})
			.then(() => {
				if (queues.get(id) === settled) queues.delete(id);
			});
		queues.set(id, settled);
		return turn;
	}

	async function live(id: string) {
		const directory = attemptDirectory(options.configDir, id);
		const text = await readFile(join(directory, REGISTRATION), "utf8").catch(
			() => undefined,
		);
		if (text === undefined) throw new Error(ENDED);
		const registration = RegistrationSchema.parse(JSON.parse(text));
		if (
			machineAttemptWorkspace(registration.attemptId) !== id ||
			registration.expiresAt <= Date.now() ||
			realpathSync(join(directory, "repo")) !== registration.checkout
		)
			throw new Error(ENDED);
		return { registration, directory: realpathSync(directory) };
	}

	/** Adds lines to the Attempt's log; a line that cannot be written stops the call. */
	async function record(
		directory: string,
		events: Array<Record<string, unknown>>,
	) {
		const path = await readFile(join(directory, STEP_LOG), "utf8").catch(
			() => undefined,
		);
		if (!path) throw new Error(LOG_NOT_OPEN);
		await appendAttemptStepLog(
			path,
			events.map((event) => `${JSON.stringify(event)}\n`).join(""),
		);
	}

	async function sandbox(
		directory: string,
		{ checkout, attemptId, workItemId, session }: AttemptRegistration,
	) {
		const git = await readCheckoutGit(checkout);
		// A runner that macOS started has a short PATH; look where Bun installs.
		const found = Bun.which("bun", {
			PATH: [
				options.env.PATH,
				"/opt/homebrew/bin",
				"/usr/local/bin",
				join(options.env.HOME ?? homedir(), ".bun", "bin"),
			]
				.filter(Boolean)
				.join(":"),
		});
		const bun = found ? realpathSync(found) : undefined;
		if (!(await lstat(join(directory, "git-head")).catch(() => undefined))) {
			// Nothing has run yet, so a half-made folder is the runner's own.
			for (const folder of [attemptPrograms(directory), attemptTemp(directory)])
				await rm(folder, { recursive: true, force: true });
			await prepareAttemptGit(directory, checkout, git, bun);
		}
		const isolation = await attemptSandbox(
			{ directory, checkout },
			{
				bun,
				hooks: git.hooks,
				objects: git.objects,
				identity: {
					TEDIX_ATTEMPT_ID: attemptId,
					TEDIX_WORK_ITEM_ID: workItemId,
					TEDIX_AGENT_SESSION: session,
				},
			},
		);
		if (!proven.has(directory)) {
			await verifyAttemptProcesses(directory, isolation);
			proven.add(directory);
		}
		const run: SandboxedRun = (args, input) =>
			collectProgram(
				isolation.launcher,
				[...isolation.args, ...args],
				{ cwd: checkout, env: isolation.env },
				input,
			);
		await markOwnCheckout(git.gitFolder);
		return { isolation, run, hooks: git.hooks };
	}

	return {
		/** Runs one command inside the sandbox and takes over a commit it made. */
		runCommand: (
			id: string,
			command: string,
			run: RunOptions,
			recheck?: () => Promise<void>,
		) =>
			inTurn(id, recheck, async () => {
				const { registration, directory } = await live(id);
				const { checkout } = registration;
				const place = await sandbox(directory, registration);
				await refreshAttemptGit(directory, checkout, place.run);
				const parts = command.match(
					new RegExp(`[\\s\\S]{1,${STEP_CHARS}}`, "gu"),
				)!;
				await record(
					directory,
					parts.map((part, index) => ({
						type: "tool.started",
						name: "machine_exec",
						command:
							parts.length === 1
								? part
								: `(${index + 1}/${parts.length}) ${part}`,
					})),
				);
				const over = new AbortController();
				const watch = setInterval(() => {
					void live(id).catch(() => over.abort());
				}, WATCH_MS);
				try {
					// Last look before the program starts; the watch takes over from here.
					await live(id);
					const signal = AbortSignal.any([
						over.signal,
						...(run.signal ? [run.signal] : []),
					]);
					const base = needsContainer(command)
						? await containerBase(checkout)
						: undefined;
					const ran: Awaited<ReturnType<typeof runShellCommand>> & {
						/** Files a container run changed in the checkout. */
						changed?: string[];
					} = base
						? await runInContainer(command, {
								...run,
								signal,
								checkout,
								base,
								isolation: place.isolation,
								run: place.run,
								hookFolder: place.hooks && relative(checkout, place.hooks),
							})
						: await runShellCommand(command, {
								...run,
								cwd: checkout,
								env: {},
								isolation: place.isolation,
								signal,
							});
					if (!base && !ran.cancelled && !ran.timedOut)
						verifyCheckoutCommandStart(checkout, ran.cwd);
					await endAttemptProcesses(directory);
					if (over.signal.aborted)
						throw new Error(
							"The task's Attempt ended while this command ran, so it was stopped",
						);
					await live(id);
					let commit: string | undefined;
					let commitProblem: string | undefined;
					try {
						commit = await takeAttemptCommit(
							directory,
							checkout,
							place.run,
							place.hooks,
						);
					} catch (error) {
						commitProblem =
							error instanceof Error ? error.message : String(error);
					}
					await record(directory, [
						ran.exitCode === null
							? {
									type: "workstation.exec.failed",
									command: parts[0],
									error: ran.timedOut
										? "Stopped at its time limit"
										: "Stopped before it ended",
								}
							: {
									type: "workstation.exec.completed",
									command: parts[0],
									exitCode: ran.exitCode,
								},
					]);
					return { ...ran, checkout, commit, commitProblem };
				} finally {
					clearInterval(watch);
					// The sandbox's own Git steps above leave nothing; a failure might.
					await endAttemptProcesses(directory);
				}
			}),

		/** Makes one file change while no command of the tedi's can be running. */
		change: <T>(
			id: string,
			tool: string,
			paths: string[],
			change: () => Promise<T>,
			recheck?: () => Promise<void>,
		) =>
			inTurn(id, recheck, async () => {
				const { registration, directory } = await live(id);
				const { hooks, gitFolder } = await readCheckoutGit(
					registration.checkout,
				);
				const hookFolder = hooks && relative(registration.checkout, hooks);
				for (const path of paths)
					if (protectedCheckoutPath(path, hookFolder))
						throw new Error(
							`${path} belongs to the runner; Git's files, its hooks and installed packages are not changed`,
						);
				await record(
					directory,
					paths.map((path) => ({
						type: "tool.started",
						name: tool === "write_file" ? tool : "edit_file",
						path,
					})),
				);
				await markOwnCheckout(gitFolder);
				return change();
			}),
	};
}
