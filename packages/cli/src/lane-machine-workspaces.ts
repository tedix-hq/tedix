import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Readable } from "node:stream";
import {
	MACHINE_COMMAND_DEFAULT_TIMEOUT_SECONDS,
	RepositoryPathSchema,
	type MACHINE_WRITE_TOOL_NAMES,
	type MachineToolInput,
} from "@tedix/api-contract/schemas/machines";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import {
	refusedMachineCommand,
	refusedMachineHomePath,
	refusedMachinePath,
	refusedMachineProtectedPath,
} from "./lane-machine-refused";

/**
 * Machine workspaces: a tedi's own checkout of the repository on a machine,
 * where it may write and edit files and run commands. The entry under
 * `machine-workspaces/<id>/repo` is either a Git worktree created here or a
 * link to a checkout already owned by a lane run.
 *
 * These handlers exist only on a machine whose saved runner settings say
 * `machineWriteMode: "allow"`. File paths stay inside the workspace. A command
 * runs through the login shell with the runner's own environment, as an agent
 * run does; `lane-machine-refused.ts` lists what is refused all the same. A
 * workspace gives a command its folder, not a boundary, so a command that
 * names no workspace runs in the owner's home folder under the same rules.
 */

type WriteToolName = (typeof MACHINE_WRITE_TOOL_NAMES)[number];
export type MachineCommandContext = {
	callId: string;
	signal?: AbortSignal;
	onChatText?: (text: string) => void;
	commandSession?: string;
};
type Handler = (
	input: MachineToolInput,
	context?: MachineCommandContext,
) => Promise<string>;

const IDLE_MS = 24 * 60 * 60_000;
const KILL_GRACE_MS = 2_000;
/** Kept from each end of a long output; together under the stored limit. */
const OUTPUT_HEAD_CHARS = 9_000;
const OUTPUT_TAIL_CHARS = 9_000;
const MAX_COMMAND_SESSIONS = 1_000;
/** Where the commits of a removed workspace stay reachable. */
const RESCUE_REF = "refs/tedix/machine-workspaces";

export async function adoptMachineWorkspace(
	configDir: string,
	checkout: string,
	id = `lane-${randomBytes(12).toString("hex")}`,
) {
	if (!/^lane-[0-9a-f]{24}$/.test(id))
		throw new Error("Invalid lane workspace ID");
	const target = await realpath(checkout);
	const directory = join(configDir, "machine-workspaces", id);
	await mkdir(directory, { recursive: true, mode: 0o700 });
	if (!(await lstat(directory)).isDirectory())
		throw new Error("Lane workspace registration must be a directory");
	const repo = join(directory, "repo");
	try {
		await symlink(target, repo, "dir");
	} catch (error) {
		if (
			(error as NodeJS.ErrnoException).code !== "EEXIST" ||
			!(await lstat(repo)).isSymbolicLink() ||
			(await realpath(repo)) !== target
		)
			throw error;
	}
	return id;
}

/** Remove only the registration for a checkout owned by a lane. */
export async function releaseMachineWorkspace(configDir: string, id: string) {
	const directory = join(configDir, "machine-workspaces", id);
	if (
		!(
			await lstat(join(directory, "repo")).catch(() => undefined)
		)?.isSymbolicLink()
	)
		return false;
	await rm(directory, { recursive: true, force: true });
	return true;
}

/**
 * The folder a workspace id resolves to, or a throw when its registration or
 * checkout is gone. A lane checks this before it starts a tedi turn: the turn
 * is not sent until the workspace it names can answer.
 */
export async function machineWorkspaceFolder(
	configDir: string,
	id: string,
): Promise<string> {
	const repo = join(configDir, "machine-workspaces", id, "repo");
	if (!(await stat(repo).catch(() => undefined))?.isDirectory())
		throw new Error(
			`No open workspace ${id} on this machine; open one with open_workspace`,
		);
	return repo;
}

export interface MachineWorkspaces {
	handlers: Record<Exclude<WriteToolName, "clean_storage">, Handler>;
	/** The folder of an open workspace; throws when there is none. */
	folder(id: string): Promise<string>;
	/** The path of a file inside a workspace; refuses a link that leaves it. */
	filePath(id: string, path: string): Promise<string>;
	approvedFilePath(name: string, path: string): Promise<string>;
}

export function machineWorkspaces(options: {
	/** The runner's own source checkout of the connected repository. */
	checkout: string;
	/** The Tedix settings folder. */
	configDir: string;
	/** The commit a new workspace starts from when none is named. */
	mainCommit: () => Promise<string>;
	/** The owner's home folder, where a command without a workspace runs. */
	home: string;
	approvedFolders?: Readonly<Record<string, string>>;
	env?: NodeJS.ProcessEnv;
}): MachineWorkspaces {
	const root = join(options.configDir, "machine-workspaces");
	const logs = join(options.configDir, "machine-command-output");
	const workingFolders = new Map<string, string>();
	let lastLogCleanup = 0;
	async function removeOldLogs() {
		const now = Date.now();
		if (now - lastLogCleanup < 60 * 60_000) return;
		lastLogCleanup = now;
		for (const name of await readdir(logs).catch(() => [] as string[])) {
			if (!/^[a-f0-9]{24}\.log$/.test(name)) continue;
			const path = join(logs, name);
			const info = await stat(path).catch(() => undefined);
			if (info && now - info.mtimeMs > IDLE_MS)
				await rm(path, { force: true }).catch(() => {});
		}
	}
	function openOutputLog() {
		mkdirSync(logs, { recursive: true, mode: 0o700 });
		const path = join(logs, `${randomBytes(12).toString("hex")}.log`);
		return { path, fd: openSync(path, "wx", 0o600) };
	}
	const env = laneChildEnv(options.env ?? process.env);
	const editing = new Set<string>();
	const editWorkspace =
		(handler: Handler): Handler =>
		async (input) => {
			const folderName = input.folder;
			const id = String(input.workspace);
			const key =
				folderName === undefined
					? id
					: await approvedFolder(String(folderName));
			if (editing.has(key)) {
				const label =
					folderName === undefined
						? `workspace ${id}`
						: `folder "${folderName}"`;
				throw new Error(`Another file change is in progress in ${label}`);
			}
			editing.add(key);
			try {
				return await handler(input);
			} finally {
				editing.delete(key);
			}
		};
	const commands = new Map<
		string,
		{
			stop: AbortController;
			output: () => string;
			finished: Promise<string>;
		}
	>();
	const git = (args: string[], timeout = 30_000) =>
		laneCommand("git", ["-C", options.checkout, ...args], {
			timeout,
			env: { ...env, GIT_TERMINAL_PROMPT: "0" },
		});

	async function folder(id: string): Promise<string> {
		const repo = await machineWorkspaceFolder(options.configDir, id);
		// The folder's time says when the workspace was last used.
		const now = new Date();
		await utimes(join(root, id), now, now).catch(() => {});
		return repo;
	}

	async function filePath(id: string, path: string): Promise<string> {
		const repo = await realpath(await folder(id));
		const { target, resolved } = await resolveFile(repo, path);
		if (resolved !== repo && !resolved.startsWith(repo + sep))
			throw new Error(`${path} leaves the workspace through a link`);
		return target;
	}

	async function approvedFolder(name: string): Promise<string> {
		const folders = options.approvedFolders ?? {};
		const configured = Object.hasOwn(folders, name) ? folders[name] : undefined;
		if (!configured)
			throw new Error(`Folder "${name}" is not approved on this machine`);
		const path = resolve(configured);
		const home = await realpath(options.home);
		const fromHome = relative(home, path);
		if (
			path === sep ||
			path === home ||
			home.startsWith(path + sep) ||
			refusedMachineHomePath(path.split(sep).filter(Boolean)) ||
			(!fromHome.startsWith(".." + sep) &&
				refusedMachineHomePath(fromHome.split(sep)))
		)
			throw new Error(`Folder "${name}" includes protected machine files`);
		if ((await realpath(path)) !== path || !(await stat(path)).isDirectory())
			throw new Error(
				`Approved folder "${name}" must be a directory without links`,
			);
		return path;
	}

	async function resolveFile(root: string, path: string) {
		const target = join(root, path);
		let existing = target;
		let entry = await lstat(existing).catch(() => undefined);
		while (!entry) {
			existing = dirname(existing);
			entry = await lstat(existing).catch(() => undefined);
		}
		const resolved = await realpath(existing);
		return { target, existing, entry, resolved };
	}

	async function approvedFilePath(name: string, path: string): Promise<string> {
		const root = await approvedFolder(name);
		const refused = refusedMachineProtectedPath(path.split("/"));
		if (refused) throw new Error(`Refused: ${refused}`);
		const { target, existing, entry, resolved } = await resolveFile(root, path);
		if (
			!target.startsWith(root + sep) ||
			existing !== resolved ||
			(existing === target && (!entry.isFile() || entry.nlink !== 1))
		)
			throw new Error(
				`${path} must be a regular file inside approved folder "${name}" without links`,
			);
		return target;
	}

	function location(input: MachineToolInput) {
		return input.folder === undefined
			? folder(String(input.workspace))
			: approvedFolder(String(input.folder));
	}

	function inputFile(input: MachineToolInput, path: string) {
		return input.folder === undefined
			? filePath(String(input.workspace), path)
			: approvedFilePath(String(input.folder), path);
	}

	/** Keeps commits that exist nowhere else, then removes the checkout. */
	async function remove(id: string): Promise<string> {
		if (await releaseMachineWorkspace(options.configDir, id)) return "";
		const repo = join(root, id, "repo");
		let kept = "";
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
				await options.mainCommit().catch(() => "refs/remotes/origin/main"),
			]);
			if (onMain.status !== 0) {
				await git(["update-ref", `${RESCUE_REF}/${id}`, commit]);
				kept = ` Its commits are kept as ${RESCUE_REF}/${id}.`;
			}
		}
		await git(["worktree", "remove", "--force", repo], 60_000);
		await rm(join(root, id), { recursive: true, force: true });
		await git(["worktree", "prune"]);
		return kept;
	}

	async function removeIdle(): Promise<void> {
		for (const id of await readdir(root).catch(() => [] as string[])) {
			const used = await stat(join(root, id)).catch(() => undefined);
			if (used && Date.now() - used.mtimeMs > IDLE_MS)
				await remove(id).catch(() => {});
		}
	}

	return {
		folder,
		filePath,
		approvedFilePath,
		handlers: {
			async open_workspace(input) {
				await removeIdle();
				const main = await options.mainCommit();
				let commit = main;
				if (input.base !== undefined) {
					const found = await git([
						"rev-parse",
						"--verify",
						"--quiet",
						`${String(input.base)}^{commit}`,
					]);
					if (found.status !== 0 || !found.stdout.trim())
						throw new Error(`This machine knows no commit ${input.base}`);
					commit = found.stdout.trim();
				}
				const id = `${input.name ?? "workspace"}-${randomBytes(4).toString("hex")}`;
				const repo = join(root, id, "repo");
				await mkdir(join(root, id), { recursive: true, mode: 0o700 });
				// A whole-repository checkout can take minutes.
				const added = await git(
					["worktree", "add", "--quiet", "--detach", repo, commit],
					10 * 60_000,
				);
				if (added.status !== 0) {
					await rm(join(root, id), { recursive: true, force: true });
					await git(["worktree", "prune"]);
					throw new Error(
						`The workspace was not created: ${(added.stderr || added.error?.message || "git worktree add failed").trim().slice(0, 300)}`,
					);
				}
				return `workspace: ${id}\nA checkout of the repository at commit ${commit.slice(0, 9)}, with no branch checked out. Give this workspace id to the other workspace tools. Dependencies are not installed.`;
			},

			close_workspace: editWorkspace(async (input) => {
				const id = String(input.workspace);
				await folder(id);
				return `Closed workspace ${id}.${await remove(id)}`;
			}),

			write_file: editWorkspace(async (input) => {
				const path = String(input.path);
				const refused = refusedMachinePath(path);
				if (refused) throw new Error(`Refused: ${refused}`);
				const target = await inputFile(input, path);
				const existing = await lstat(target).catch(() => undefined);
				if (existing?.isDirectory()) throw new Error(`${path} is a folder`);
				if (existing?.isSymbolicLink())
					throw new Error(`${path} is a link; links are not written through`);
				await mkdir(dirname(target), { recursive: true });
				const content = String(input.content);
				await writeFile(target, content, "utf8");
				return `${existing ? "Replaced" : "Created"} ${path} (${content.length} characters)`;
			}),

			edit_file: editWorkspace(async (input) => {
				const path = String(input.path);
				const refused = refusedMachinePath(path);
				if (refused) throw new Error(`Refused: ${refused}`);
				const target = await inputFile(input, path);
				const existing = await lstat(target).catch(() => undefined);
				if (!existing?.isFile())
					throw new Error(
						existing ? `${path} is not a file` : `No such file: ${path}`,
					);
				const content = await readFile(target, "utf8");
				const oldText = String(input.oldText);
				const newText = String(input.newText);
				if (oldText === newText)
					throw new Error(
						"oldText and newText are the same; nothing to change",
					);
				const count = content.split(oldText).length - 1;
				if (count === 0)
					throw new Error(
						`oldText was not found in ${path}. ${
							oldText.trim() !== oldText && content.includes(oldText.trim())
								? "Spaces or line breaks at its start or end differ from the file."
								: content
											.replace(/\s+/g, " ")
											.includes(oldText.replace(/\s+/g, " ").trim())
									? "Line breaks or indentation differ from the file."
									: "Read the file again and copy the exact text."
						}`,
					);
				if (count > 1 && input.replaceAll !== true)
					throw new Error(
						`oldText occurs ${count} times in ${path}. Add surrounding text so it occurs once, or set replaceAll.`,
					);
				const index = content.indexOf(oldText);
				await writeFile(
					target,
					input.replaceAll === true
						? content.split(oldText).join(newText)
						: content.slice(0, index) +
								newText +
								content.slice(index + oldText.length),
					"utf8",
				);
				return `Replaced ${count} occurrence${count === 1 ? "" : "s"} in ${path}, the first at line ${content.slice(0, index).split("\n").length}`;
			}),

			apply_patch: editWorkspace(async (input) => {
				const id = String(input.workspace);
				const repo = await folder(id);
				const patch = String(input.patch);
				if (
					!patch.startsWith("diff --git ") ||
					/^(?:rename |copy |old mode |new mode |GIT binary patch|Binary files )/m.test(
						patch,
					) ||
					/^(?:index \S+ |(?:new|deleted) file mode )(?!100(?:644|755)\r?$)/m.test(
						patch,
					)
				)
					throw new Error(
						"Give a unified Git diff for regular text files without renames, copies or mode changes",
					);
				const apply = (...args: string[]) =>
					laneCommand(
						"git",
						["-C", repo, "apply", "--whitespace=nowarn", ...args, "-"],
						{ timeout: 20_000, env },
						patch,
					);
				const stats = await apply("--numstat", "-z");
				if (stats.status !== 0)
					throw new Error(
						`Invalid patch: ${stats.stderr.trim() || stats.error?.message || "git apply failed"}`,
					);
				const paths = stats.stdout
					.split("\0")
					.filter(Boolean)
					.map((entry) => {
						const match = /^\d+\t\d+\t(.+)$/u.exec(entry);
						if (!match || !RepositoryPathSchema.safeParse(match[1]).success)
							throw new Error(
								"The patch must name regular text files inside the workspace",
							);
						return match[1]!;
					});
				if (paths.length === 0)
					throw new Error("The patch has no file changes");
				for (const path of paths) {
					const refused = refusedMachinePath(path.toLowerCase());
					if (refused) throw new Error(`Refused: ${refused}`);
					const target = await filePath(id, path);
					const existing = await lstat(target).catch(
						(error: NodeJS.ErrnoException) => {
							if (error.code !== "ENOENT") throw error;
						},
					);
					if (existing && !existing.isFile())
						throw new Error(`${path} is not a regular file`);
				}
				// Without --reject, Git checks every hunk before writing any file.
				const applied = await apply();
				if (applied.status !== 0)
					throw new Error(
						`Patch did not apply: ${applied.stderr.trim() || applied.error?.message || "git apply failed"}`,
					);
				return `Applied patch to ${new Set(paths).size} files\n${paths.join("\n")}`;
			}),

			async push_branch(input, context) {
				const cwd = await realpath(await location(input));
				const runGit = (args: string[]) =>
					laneCommand("git", args, {
						cwd,
						env: { ...env, GIT_TERMINAL_PROMPT: "0" },
						timeout: 60_000,
						signal: context?.signal,
					});
				const { branch, commit, remote } = input;
				const ref = `refs/heads/${branch}`;
				const [head, top, origin, branchCheck] = await Promise.all([
					runGit(["rev-parse", "HEAD"]),
					runGit(["rev-parse", "--show-toplevel"]),
					runGit(["remote", "get-url", "--push", "--all", "origin"]),
					runGit(["check-ref-format", ref]),
				]);
				if (top.status !== 0 || top.stdout.trim() !== cwd)
					throw new Error("The selected folder must be a Git checkout root");
				if (head.status !== 0 || head.stdout.trim() !== commit)
					throw new Error("The checkout is no longer at the requested commit");
				if (origin.status !== 0 || origin.stdout.trim() !== remote)
					throw new Error(
						"The destination must match the checkout's single origin push URL",
					);
				if (branchCheck.status !== 0)
					throw new Error("The destination branch name is invalid");
				const result = await runGit([
					"-c",
					"remote.origin.mirror=false",
					"push",
					"--no-force",
					"--no-follow-tags",
					"--recurse-submodules=no",
					"--",
					"origin",
					`${commit}:${ref}`,
				]);
				if (result.status !== 0)
					throw new Error(
						`Push not confirmed: ${(result.stderr || result.error?.message || "Git push failed").trim()}`,
					);
				return `Pushed ${commit} to ${ref}`;
			},

			async run_command(input, context) {
				const command = String(input.command);
				const refused = refusedMachineCommand(command);
				if (refused) throw new Error(`Refused: ${refused}`);
				const seconds = Number(
					input.timeoutSeconds ?? MACHINE_COMMAND_DEFAULT_TIMEOUT_SECONDS,
				);
				const stop = new AbortController();
				const signal = context?.signal
					? AbortSignal.any([stop.signal, context.signal])
					: stop.signal;
				let output = () => "";
				const finished = (async () => {
					const base =
						input.workspace === undefined && input.folder === undefined
							? options.home
							: await location(input);
					const key = context?.commandSession
						? JSON.stringify([
								context.commandSession,
								input.workspace,
								input.folder,
							])
						: undefined;
					const remembered = key && workingFolders.get(key);
					const rememberedFolder =
						remembered && (await realpath(remembered).catch(() => undefined));
					const cwd =
						rememberedFolder &&
						(input.folder === undefined ||
							rememberedFolder === base ||
							rememberedFolder.startsWith(base + sep)) &&
						(await stat(rememberedFolder).catch(() => undefined))?.isDirectory()
							? rememberedFolder
							: await realpath(base);
					await removeOldLogs();
					const ran = await runShellCommand(command, {
						cwd,
						env,
						trackCwd: key !== undefined,
						openOutputLog,
						timeoutMs: seconds * 1_000,
						signal,
						onStart: (read) => {
							output = read;
						},
					});
					if (
						key &&
						ran.cwd &&
						ran.cwd !== cwd &&
						!ran.cancelled &&
						!ran.timedOut
					) {
						workingFolders.delete(key);
						workingFolders.set(key, ran.cwd);
						if (workingFolders.size > MAX_COMMAND_SESSIONS) {
							const oldest = workingFolders.keys().next().value;
							if (oldest !== undefined) workingFolders.delete(oldest);
						}
					}
					const status = ran.cancelled
						? "Stopped"
						: ran.timedOut
							? `Stopped after ${seconds} seconds (the timeout)`
							: ran.exitCode === null
								? `Ended by signal ${ran.signal}`
								: `Exit code ${ran.exitCode}`;
					return `${status}\n${ran.output || "(no output)"}`;
				})();
				if (context)
					commands.set(context.callId, {
						stop,
						output: () => output(),
						finished,
					});
				try {
					return await finished;
				} finally {
					if (context) commands.delete(context.callId);
				}
			},

			async read_command_output({ callId }) {
				const command = commands.get(String(callId));
				if (!command)
					return "Command is no longer active on this runner. Read its original result for the final status.";
				return `Command is active\n${command.output() || "(no output yet)"}`;
			},

			async stop_command({ callId }) {
				const command = commands.get(String(callId));
				if (!command)
					return "Command is no longer active on this runner. Read its original result for the final status.";
				command.stop.abort();
				return command.finished;
			},
		},
	};
}

/**
 * Runs one command line through the login shell in its own process group,
 * with standard output and error combined in arrival order. On the timeout the
 * whole group is asked to end and, two seconds later, killed. A long output
 * keeps its start and its end.
 */
export function runShellCommand(
	command: string,
	options: {
		cwd: string;
		env: NodeJS.ProcessEnv;
		timeoutMs: number;
		killGraceMs?: number;
		signal?: AbortSignal;
		onStart?: (output: () => string) => void;
		trackCwd?: boolean;
		openOutputLog?: () => { path: string; fd: number };
	},
): Promise<{
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	cancelled: boolean;
	output: string;
	cwd?: string;
}> {
	return new Promise((resolve, reject) => {
		if (options.signal?.aborted) {
			resolve({
				exitCode: null,
				signal: null,
				timedOut: false,
				cancelled: true,
				output: "",
			});
			return;
		}
		const named = options.env.SHELL ?? "";
		const shell = /\/(?:bash|zsh)$/.test(named)
			? named
			: process.platform === "darwin"
				? "/bin/zsh"
				: "/bin/bash";
		// Keep the directory out of stdout and stderr. The EXIT trap also runs
		// after a nonzero exit, as long as the shell had a chance to exit normally.
		const script = options.trackCwd
			? `trap 'builtin pwd -P >&3' EXIT
${command}`
			: command;
		const child = spawn(shell, ["-lc", script], {
			cwd: options.cwd,
			env: options.env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe", options.trackCwd ? "pipe" : "ignore"],
		});
		// A fourth stdio entry widens spawn's return type; the first three are fixed.
		const [, stdout, stderr, folderPipe] = child.stdio as [
			unknown,
			Readable,
			Readable,
			Readable | null | undefined,
			unknown,
		];
		let finalFolder = "";
		folderPipe?.setEncoding("utf8").on("data", (chunk: string) => {
			finalFolder = (finalFolder + chunk).slice(0, 16_384);
		});
		let head = "";
		let tail = "";
		let total = 0;
		let log: { path: string; fd: number } | undefined;
		let logFailed = false;
		let logClosed = false;
		const closeLog = () => {
			if (!log || logClosed) return;
			logClosed = true;
			closeSync(log.fd);
		};
		const collect = (text: string) => {
			if (options.openOutputLog && !logFailed) {
				try {
					if (
						!log &&
						total + text.length > OUTPUT_HEAD_CHARS + OUTPUT_TAIL_CHARS
					) {
						log = options.openOutputLog();
						writeFileSync(log.fd, head + tail);
					}
					if (log) writeFileSync(log.fd, text);
				} catch {
					closeLog();
					log = undefined;
					logFailed = true;
				}
			}
			total += text.length;
			const room = OUTPUT_HEAD_CHARS - head.length;
			head += text.slice(0, Math.max(room, 0));
			tail = (tail + text.slice(Math.max(room, 0))).slice(-OUTPUT_TAIL_CHARS);
		};
		stdout.setEncoding("utf8").on("data", collect);
		stderr.setEncoding("utf8").on("data", collect);
		const output = () => {
			const omitted = total - head.length - tail.length;
			if (omitted <= 0) return head + tail;
			const location = log
				? `Full output on this machine: ${log.path}\n`
				: logFailed
					? "The full output could not be saved on this machine.\n"
					: "";
			return `${location}${head}\n[... ${omitted} characters left out ...]\n${tail}`;
		};
		options.onStart?.(output);
		const signalGroup = (signal: NodeJS.Signals) => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, signal);
			} catch {
				// The group already ended.
			}
		};
		let timedOut = false;
		let cancelled = false;
		let force: ReturnType<typeof setTimeout> | undefined;
		const stop = () => {
			if (force) return;
			signalGroup("SIGTERM");
			force = setTimeout(
				() => signalGroup("SIGKILL"),
				options.killGraceMs ?? KILL_GRACE_MS,
			);
		};
		const cancel = () => {
			cancelled = true;
			stop();
		};
		options.signal?.addEventListener("abort", cancel, { once: true });
		const deadline = setTimeout(() => {
			timedOut = true;
			stop();
		}, options.timeoutMs);
		const cleanup = () => {
			closeLog();
			clearTimeout(deadline);
			clearTimeout(force);
			options.signal?.removeEventListener("abort", cancel);
		};
		child.on("error", (error) => {
			cleanup();
			reject(new Error(`The command could not start: ${error.message}`));
		});
		child.on("close", (exitCode, signal) => {
			// A descendant may have closed its pipes and ignored SIGTERM.
			if (force) signalGroup("SIGKILL");
			cleanup();
			const cwd = finalFolder.endsWith("\n") ? finalFolder.slice(0, -1) : "";
			resolve({
				exitCode,
				signal,
				timedOut,
				cancelled,
				output: output(),
				...(isAbsolute(cwd) ? { cwd } : {}),
			});
		});
	});
}
