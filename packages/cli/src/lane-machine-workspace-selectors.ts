import { lstat, realpath, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import {
	refusedMachineHomePath,
	refusedMachineProtectedPath,
} from "./lane-machine-refused";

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

export function machineWorkspaceSelectors(
	folder: (id: string) => Promise<string>,
	options: {
		home: string;
		approvedFolders?: Readonly<Record<string, string>>;
	},
) {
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

	return { filePath, approvedFolder, approvedFilePath, location, inputFile };
}
