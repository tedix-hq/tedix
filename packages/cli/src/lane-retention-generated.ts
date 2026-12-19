import { execFile } from "node:child_process";
import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { promisify } from "node:util";
import { REGENERABLE_DIRECTORIES } from "./lane-retention-config";
import { git } from "./lane-retention-git";

const LOCKFILES = [
	"bun.lock",
	"bun.lockb",
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"yarn.lock",
];

function hasInstallLock(repo: string, path: string) {
	for (let dir = dirname(path); ; dir = dirname(dir)) {
		if (
			existsSync(join(dir, "package.json")) &&
			LOCKFILES.some((name) => existsSync(join(dir, name)))
		)
			return true;
		if (dir === repo) return false;
	}
}

export function selfContainedCheckout(path: string): boolean {
	const gitDir = join(path, ".git");
	return (
		!!lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() &&
		!existsSync(join(gitDir, "commondir")) &&
		!existsSync(join(gitDir, "objects", "info", "alternates"))
	);
}

/** Walk ordinary directories without following links, Git metadata or output. */
export function* scanDirectories(root: string, deadline: number) {
	const stack = [root];
	while (stack.length && Date.now() < deadline) {
		const path = stack.pop()!;
		yield path;
		if (path !== root && REGENERABLE_DIRECTORIES.has(basename(path))) continue;
		for (const entry of readdirSync(path, { withFileTypes: true })) {
			if (entry.isDirectory() && entry.name !== ".git")
				stack.push(join(path, entry.name));
		}
	}
}

export async function noEmbeddedGit(
	path: string,
	deadline: number,
	checkMetadata = false,
) {
	const protectedEntry = checkMetadata
		? ["(", "-name", ".git", "-o", "-acl", ")"]
		: ["-name", ".git"];
	const run = (command: string, args: string[]) =>
		promisify(execFile)(command, args, {
			timeout: Math.max(1, Math.min(30_000, deadline - Date.now())),
		});
	try {
		const { stdout } = await run("find", [
			path,
			...protectedEntry,
			"-print",
			"-quit",
		]);
		if (stdout || Date.now() >= deadline) return false;
		if (!checkMetadata) return true;
		const attrs = await run("/usr/bin/xattr", ["-rs", path]);
		// Files created by ordinary installs may carry macOS provenance.
		// Other attributes (including resource forks) could be unique.
		return (
			!attrs.stderr &&
			Date.now() < deadline &&
			attrs.stdout
				.split("\n")
				.every((line) => !line || line.endsWith(": com.apple.provenance"))
		);
	} catch {
		// An interrupted or unreadable scan does not establish reproducibility.
		return false;
	}
}

/**
 * Names alone are not proof: require a repository ignore rule, no tracked
 * files, and no embedded Git data. Legacy backups are eligible only for
 * node_modules with a package manifest and lockfile in the same checkout.
 */
export async function* regenerableDirs(
	repo: string,
	deadline = Infinity,
	dependenciesOnly = false,
) {
	const top = await git(repo, ["rev-parse", "--show-toplevel"]);
	if (!top.ok || top.stdout.trim() !== realpathSync(repo)) return;
	const nested = new Set<string>();
	for (const path of scanDirectories(repo, deadline)) {
		if (path === repo) continue;
		if (nested.has(dirname(path)) || existsSync(join(path, ".git"))) {
			nested.add(path);
			continue;
		}
		const name = basename(path);
		if (!REGENERABLE_DIRECTORIES.has(name)) continue;
		if (dependenciesOnly && name !== "node_modules") continue;
		if (
			name === "node_modules" &&
			dependenciesOnly &&
			!hasInstallLock(repo, path)
		)
			continue;
		const rel = path.slice(repo.length + 1);
		const ignored = await git(repo, [
			"-c",
			"core.excludesFile=/dev/null",
			"check-ignore",
			"-v",
			"--",
			rel,
		]);
		if (
			!ignored.ok ||
			!/^(?:[^\t]*\/)?\.gitignore:\d+:[^!]/.test(ignored.stdout)
		)
			continue;
		const tracked = await git(repo, [
			"--literal-pathspecs",
			"ls-files",
			"-z",
			"--",
			rel,
		]);
		if (!tracked.ok || tracked.stdout) continue;
		const committed = await git(repo, [
			"--literal-pathspecs",
			"ls-tree",
			"-z",
			"HEAD",
			"--",
			rel,
		]);
		if (!committed.ok || committed.stdout) continue;
		if (await noEmbeddedGit(path, deadline)) yield path;
	}
}
