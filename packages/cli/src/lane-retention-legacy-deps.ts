import { execFile } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { promisify } from "node:util";
import { dependencySeedsDir } from "./lane-dependency-retention";
import { dependencySeedKey } from "./lane-dependency-seed";

/**
 * Older recovery folders may lack Git metadata. An ignored-looking name
 * alone is insufficient. Accept a complete match against a seed from a
 * successful install of the saved lockfile, including links and file modes.
 */
export async function matchesDependencySeed(
	backup: string,
	path: string,
	configDir: string,
	deadline: number,
): Promise<boolean> {
	if (process.platform !== "darwin") return false;
	const installed = dirname(path);
	const lock = ["bun.lock", "bun.lockb"].find((name) =>
		lstatSync(join(installed, name), { throwIfNoEntry: false })?.isFile(),
	);
	if (!lock || !existsSync(join(installed, "package.json"))) return false;
	for (let sourceRoot = installed; ; sourceRoot = dirname(sourceRoot)) {
		const key = dependencySeedKey(
			relative(sourceRoot, installed),
			join(installed, lock),
		);
		const seed = join(dependencySeedsDir(configDir), key, "node_modules");
		if (lstatSync(seed, { throwIfNoEntry: false })?.isDirectory()) {
			try {
				const { stdout, stderr } = await promisify(execFile)(
					"/usr/bin/rsync",
					[
						"--archive",
						"--hard-links",
						"--checksum",
						"--delete",
						"--itemize-changes",
						"--dry-run",
						"--",
						`${seed}/`,
						`${path}/`,
					],
					{ timeout: Math.max(1, Math.min(20_000, deadline - Date.now())) },
				);
				if (!stdout && !stderr && Date.now() < deadline) return true;
			} catch {
				// An incomplete or unreadable comparison cannot prove a match.
			}
		}
		if (sourceRoot === backup || Date.now() >= deadline) return false;
	}
}
