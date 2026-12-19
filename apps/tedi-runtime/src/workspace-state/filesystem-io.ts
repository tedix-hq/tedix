// Derived from the MIT-licensed state API in Cloudflare Shell 0.4.3.
// Copyright (c) 2025 Cloudflare, Inc. See LICENSE in this directory.
import type { StateBackend, StateDirent, StateStat } from "./backend";
import type { FileSystem, FsStat } from "./filesystem";
import { stateDirent, toStateStat } from "./helpers";

export async function readIfExists<T>(
	read: () => Promise<T>,
): Promise<T | null> {
	try {
		return await read();
	} catch (error) {
		if (error instanceof Error && error.message.includes("ENOENT")) return null;
		throw error;
	}
}

export function statIfExists(
	getStat: () => Promise<FsStat>,
): Promise<StateStat | null> {
	return readIfExists(async () => toStateStat(await getStat()));
}

export async function readSortedDirents(
	fs: Pick<FileSystem, "readdirWithFileTypes">,
	path: string,
): Promise<StateDirent[]> {
	const entries = await fs.readdirWithFileTypes(path);
	return entries
		.map((entry) => stateDirent(entry.name, entry.type))
		.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

export async function listFilePaths(
	ops: Pick<StateBackend, "glob" | "lstat">,
	pattern: string,
): Promise<string[]> {
	const paths = await ops.glob(pattern);
	const files: string[] = [];
	for (const path of paths) {
		const stat = await ops.lstat(path);
		if (stat?.type === "file") {
			files.push(path);
		}
	}
	return files;
}
