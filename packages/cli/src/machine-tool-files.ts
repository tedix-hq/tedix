import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { isMachineHomePath } from "@tedix/api-contract/schemas/machine-tool-names";
import { type MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { machineHome } from "./lane-machine-home";
import type { machineWorkspaces } from "./lane-machine-workspaces";
import {
	failure,
	type machineToolCommands,
	overflowed,
} from "./machine-tool-commands";

const FILE_LINE_LIMIT = 400;
const LINE_LIMIT = 300;

/** macOS: refuse the open when any part of the path is a link. */
const O_NOFOLLOW_ANY = 0x20000000;

/**
 * Reads the file its checked path leads to. A command can still be running in
 * the workspace, so a folder swapped for a link after the check is refused.
 */
async function readWithoutLinks(target: string) {
	const file = await open(
		await realpath(target),
		constants.O_RDONLY |
			(process.platform === "darwin" ? O_NOFOLLOW_ANY : constants.O_NOFOLLOW),
	);
	try {
		return await file.readFile("utf8");
	} finally {
		await file.close();
	}
}

function numbered(lines: string[], input: MachineToolInput) {
	if (lines.at(-1) === "") lines.pop();
	const start = Number(input.startLine ?? 1);
	const end = Math.min(
		Number(input.endLine ?? Number.POSITIVE_INFINITY),
		start + FILE_LINE_LIMIT - 1,
		lines.length,
	);
	return `lines ${start}-${end} of ${lines.length}\n${lines
		.slice(start - 1, end)
		.map((line, index) => `${start + index}\t${line}`)
		.join("\n")}`;
}

export function machineFileTools(
	{
		git,
		mainCommit,
	}: Pick<ReturnType<typeof machineToolCommands>, "git" | "mainCommit">,
	home: ReturnType<typeof machineHome>,
	workspaces: ReturnType<typeof machineWorkspaces>,
	write?: boolean,
) {
	return {
		async read_file(input: MachineToolInput) {
			const path = String(input.path);
			if (input.folder !== undefined) {
				if (!write) throw new Error("Machine folder access is off");
				const file = await workspaces.approvedFilePath(
					String(input.folder),
					path,
				);
				const contents = await readFile(file, "utf8");
				if (contents.includes("\0"))
					throw new Error(`${path} is not a text file`);
				return `${path} in folder ${input.folder}, ${numbered(contents.split("\n"), input)}`;
			}
			if (isMachineHomePath(path)) {
				if (!write)
					throw new Error(
						"This machine reads only its repository; its owner has not switched on the tools that reach further",
					);
				return `${path}, ${numbered((await home.readText(path)).split("\n"), input)}`;
			}
			if (input.workspace !== undefined) {
				// The file as the workspace has it now, committed or not.
				const text = await readWithoutLinks(
					await workspaces.filePath(String(input.workspace), path),
				).catch(() => {
					throw new Error(`No such file in the workspace: ${path}`);
				});
				if (text.includes("\0")) throw new Error(`${path} is not a text file`);
				return `${path} in workspace ${input.workspace}, ${numbered(text.split("\n"), input)}`;
			}
			const commit = await mainCommit();
			const listed = await git(["ls-tree", "-z", commit, "--", path]);
			if (listed.status !== 0) throw failure("Reading the file", listed);
			const entry = listed.stdout
				.split("\0")
				.map((line) => /^(\d+) (\w+) [0-9a-f]+\t([\s\S]*)$/.exec(line))
				.find((match) => match?.[3] === path);
			if (!entry) throw new Error(`No such file on main: ${path}`);
			// A link could point out of the checkout; it is never followed.
			if (entry[1] === "120000")
				throw new Error(`${path} is a link; links are not followed`);
			if (entry[2] !== "blob") throw new Error(`${path} is not a file`);
			const shown = await git(["show", `${commit}:${path}`]);
			if (shown.status !== 0) throw failure("Reading the file", shown);
			if (shown.stdout.includes("\0"))
				throw new Error(`${path} is not a text file`);
			return `${path} at ${commit.slice(0, 9)}, ${numbered(shown.stdout.split("\n"), input)}`;
		},

		async find_files(input: MachineToolInput) {
			const folder =
				input.workspace === undefined
					? undefined
					: await workspaces.folder(String(input.workspace));
			const prefix =
				input.pathPrefix === undefined ? [] : [String(input.pathPrefix)];
			const listed = folder
				? await git(
						[
							"ls-files",
							"-z",
							"--cached",
							"--others",
							"--exclude-standard",
							"--",
							...prefix,
						],
						{ directory: folder },
					)
				: await git([
						"ls-tree",
						"-r",
						"-z",
						"--name-only",
						await mainCommit(),
						"--",
						...prefix,
					]);
			if (listed.status !== 0) throw failure("Finding files by name", listed);
			const pattern = new Bun.Glob(String(input.pattern));
			const max = Number(input.maxResults ?? 50);
			const matches: string[] = [];
			for (const path of new Set(listed.stdout.split("\0"))) {
				if (!path || !pattern.match(basename(path))) continue;
				if (
					folder &&
					!(await lstat(join(folder, path)).catch(() => undefined))?.isFile()
				)
					continue;
				if (matches.length === max)
					return `${matches.join("\n")}\n[showing the first ${max} matches; there are more]`;
				matches.push(path);
			}
			return matches.join("\n") || "No matches";
		},

		async search_code(input: MachineToolInput) {
			// A workspace is searched as its files are now, new files included.
			const folder =
				input.workspace === undefined
					? undefined
					: await workspaces.folder(String(input.workspace));
			const commit = folder ? "" : await mainCommit();
			const max = Number(input.maxResults ?? 50);
			const grep = (mode: "-E" | "-F") =>
				git(
					[
						"grep",
						"-n",
						"-I",
						"--no-color",
						...(folder ? ["--untracked"] : []),
						mode,
						"-e",
						String(input.pattern),
						...(folder ? [] : [commit]),
						"--",
						...(input.pathPrefix === undefined
							? []
							: [String(input.pathPrefix)]),
					],
					{ directory: folder, maxBuffer: 4 * 1024 * 1024 },
				);
			let found = await grep("-E");
			// A pattern that is not a valid expression is searched as plain text.
			if (!found.error && (found.status ?? 2) > 1) found = await grep("-F");
			if (found.status === 1 && !found.stdout) return "No matches";
			if (found.status !== 0 && !overflowed(found))
				throw failure("Searching the code", found);
			const lines = found.stdout.split("\n").filter(Boolean);
			const shown = lines.slice(0, max).map((line) => {
				const from = folder ? 0 : commit.length + 1;
				return line.slice(from, from + LINE_LIMIT);
			});
			return `${shown.join("\n")}${lines.length > max || overflowed(found) ? `\n[showing the first ${shown.length} matches; there are more]` : ""}`;
		},
	};
}
