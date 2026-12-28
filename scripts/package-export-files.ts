import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { detachedGitEnv } from "./oss/git-env.ts";

/**
 * Every workspace that declares `exports` is checked; the list is discovered, not
 * curated. A workspace without `exports` (apps, private leaves) is skipped.
 */
export function discoverExportingPackageDirs(): string[] {
	const root = readJson("package.json");
	const globs = Array.isArray(root.workspaces)
		? (root.workspaces as unknown[]).filter(
				(entry): entry is string => typeof entry === "string",
			)
		: [];
	const dirs: string[] = [];
	for (const glob of globs) {
		const parent = glob.endsWith("/*") ? glob.slice(0, -2) : glob;
		if (!existsSync(parent)) continue;
		for (const entry of readdirSync(parent, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const dir = join(parent, entry.name);
			const packageJsonPath = join(dir, "package.json");
			if (!existsSync(packageJsonPath)) continue;
			const exportsField = readJson(packageJsonPath).exports;
			if (
				!exportsField ||
				typeof exportsField !== "object" ||
				Array.isArray(exportsField)
			) {
				continue;
			}
			dirs.push(dir);
		}
	}
	return dirs.sort();
}

const TEXT_SOURCE_EXTENSIONS = new Set([
	".astro",
	".js",
	".jsx",
	".mjs",
	".mts",
	".ts",
	".tsx",
]);

/** `known` names files that certainly exist, which then need no look at the disk. */
export function gitLsFiles(
	known: (path: string) => boolean = () => false,
): string[] {
	const result = spawnSync(
		"git",
		["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
		{
			encoding: "utf8",
			env: detachedGitEnv(),
			maxBuffer: 64 * 1024 * 1024,
		},
	);
	if (result.status !== 0)
		throw new Error(result.stderr || "git ls-files failed");
	return result.stdout
		.split("\0")
		.filter((path) => isSourceTextFile(path) || /\.[cm]?[jt]sx?$/.test(path))
		.filter(
			(path) =>
				known(path) ||
				statSync(path, { throwIfNoEntry: false })?.isFile() === true,
		)
		.sort();
}

function extension(path: string): string {
	const dot = path.lastIndexOf(".");
	return dot === -1 ? "" : path.slice(dot);
}

function isSourceTextFile(path: string): boolean {
	return TEXT_SOURCE_EXTENSIONS.has(extension(path));
}

export function readJson(path: string): Record<string, unknown> {
	return JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
}
