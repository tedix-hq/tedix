import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const FOLDERS = [
	"/Applications",
	"/System/Applications",
	"/System/Cryptexes/App/System/Applications",
	"/System/Library/CoreServices",
	join(homedir(), "Applications"),
];

export type InstalledApp = { name: string; path: string; bundle: string };
const run = promisify(execFile);
const key = (name: string) => name.normalize("NFC").toLowerCase();

/** Never construct a path from model text. Index app folders, including
 * vendor subfolders, without following symlinks or entering app packages. */
export async function installedMacApps(folders = FOLDERS) {
	const paths = new Map<string, { name: string; path: string } | null>();
	async function scan(folder: string, depth: number): Promise<void> {
		const entries = await readdir(folder, { withFileTypes: true }).catch(
			() => [],
		);
		for (const entry of entries) {
			if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
			if (
				folder === "/System/Library/CoreServices" &&
				entry.name !== "Finder.app"
			)
				continue;
			const path = join(folder, entry.name);
			if (!entry.name.endsWith(".app")) {
				if (depth && !entry.name.includes(".")) await scan(path, depth - 1);
				continue;
			}
			const name = entry.name.slice(0, -4).normalize("NFC");
			const id = key(name);
			paths.set(id, paths.has(id) ? null : { name, path });
		}
	}
	await Promise.all(folders.map((folder) => scan(folder, 2)));
	return {
		names: Array.from(paths.values()).flatMap((app) => (app ? [app.name] : [])),
		async resolve(
			name: string,
			task: string,
		): Promise<InstalledApp | undefined> {
			const id = key(name);
			const app = paths.get(id);
			if (!app) return;
			// A proposal for a shorter name cannot borrow permission from a longer one.
			const words = key(task).replace(/\s+/gu, " ");
			for (const other of paths.keys()) {
				if (other.startsWith(id + " ") && words.includes(other)) return;
			}
			// Read only the chosen bundle, without launching or loading its executable.
			const info = await run(
				"/usr/bin/plutil",
				[
					"-extract",
					"CFBundleIdentifier",
					"raw",
					"-o",
					"-",
					join(app.path, "Contents", "Info.plist"),
				],
				{ timeout: 1500 },
			).catch(() => undefined);
			const bundle = info?.stdout.trim();
			if (!bundle || !/^[a-z0-9][a-z0-9._-]+$/i.test(bundle)) return;
			if (
				/terminal|iterm|password|settings|systempreferences|keychain|schlüsselbund|script\s*editor|warp|ghostty|tedix/i.test(
					app.name + " " + bundle,
				)
			)
				return;
			return { ...app, bundle };
		},
	};
}
