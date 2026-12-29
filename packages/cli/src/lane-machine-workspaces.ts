import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import {
	RepositoryPathSchema,
	type MachineToolInput,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import { type MACHINE_WRITE_TOOL_NAMES } from "@tedix/api-contract/schemas/machine-tool-names";
import { attemptCheckouts } from "./attempt-checkout";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import { refusedMachinePath } from "./lane-machine-refused";
import {
	type MachineCommandContext,
	machineWorkspaceCommands,
} from "./lane-machine-workspace-commands";
import { machineWorkspaceLifecycle } from "./lane-machine-workspace-lifecycle";
import { machineWorkspaceSelectors } from "./lane-machine-workspace-selectors";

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
type Handler = (
	input: MachineToolInput,
	context?: MachineCommandContext,
) => Promise<string>;

export interface MachineWorkspaces {
	handlers: Record<
		Exclude<
			WriteToolName,
			"clean_storage" | "control_mac" | "browser_tab" | `terminal_${string}`
		>,
		Handler
	>;
	/** The checkout or approved folder a call names. */
	location(input: MachineToolInput): Promise<string>;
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
	const env = laneChildEnv(options.env ?? process.env);
	const { folder, open, close } = machineWorkspaceLifecycle(options, env);
	const { filePath, approvedFolder, approvedFilePath, location, inputFile } =
		machineWorkspaceSelectors(folder, options);
	const attempts = attemptCheckouts({ configDir: options.configDir, env });
	const editing = new Set<string>();
	const editWorkspace =
		(handler: Handler): Handler =>
		async (input, context) => {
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
				return await handler(input, context);
			} finally {
				editing.delete(key);
			}
		};
	/** Under the owner's switch, a file change needs the live Attempt too. */
	const inAttempt =
		(tool: string, handler: Handler): Handler =>
		(input, context) =>
			context?.attemptIsolation
				? attempts.change(
						String(input.workspace),
						tool,
						[String(input.path)],
						() => handler(input),
						context.recheck,
					)
				: handler(input);
	return {
		folder,
		filePath,
		approvedFilePath,
		location,
		handlers: {
			async open_workspace(input) {
				const { id, commit } = await open(
					String(input.name ?? "workspace"),
					input.base === undefined ? undefined : String(input.base),
				);
				return `workspace: ${id}\nA checkout of the repository at commit ${commit.slice(0, 9)}, with no branch checked out. Give this workspace id to the other workspace tools. Dependencies are not installed.`;
			},

			close_workspace: editWorkspace(async (input) => {
				const id = String(input.workspace);
				const rescueRef = await close(id);
				return `Closed workspace ${id}.${rescueRef ? ` Its commits are kept as ${rescueRef}.` : ""}`;
			}),

			write_file: editWorkspace(
				inAttempt("write_file", async (input) => {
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
			),

			edit_file: editWorkspace(
				inAttempt("edit_file", async (input) => {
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
			),

			apply_patch: editWorkspace(async (input, context) => {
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
				const change = async () => {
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
				};
				await (context?.attemptIsolation
					? attempts.change(id, "apply_patch", paths, change, context.recheck)
					: change());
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

			...machineWorkspaceCommands({
				configDir: options.configDir,
				home: options.home,
				env,
				location,
				attempts,
			}),
		},
	};
}
