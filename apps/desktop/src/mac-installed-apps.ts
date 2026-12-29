import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

const FOLDERS = [
	"/Applications",
	"/Applications/Utilities",
	"/System/Applications",
	"/System/Applications/Utilities",
	// Safari and Finder live outside the usual folders.
	"/System/Cryptexes/App/System/Applications",
	"/System/Library/CoreServices",
	join(homedir(), "Applications"),
];

/** Names of the apps on this Mac, as `open -a` takes them. */
export async function installedMacApps(): Promise<string[]> {
	const found = await Promise.all(
		FOLDERS.map(async (folder) => {
			const entries = await readdir(folder).catch(() => []);
			return entries
				.filter((name) => name.endsWith(".app"))
				.map((name) => name.slice(0, -4))
				.filter(
					(name) => !folder.endsWith("CoreServices") || name === "Finder",
				);
		}),
	);
	return [...new Set(found.flat())];
}
