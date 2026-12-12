import { createHash } from "node:crypto";
import {
	type Dirent,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	utimesSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { dlopen, FFIType, ptr } from "bun:ffi";

/**
 * Fresh run worktrees start from a copy-on-write clone of the dependency
 * folders another worktree already installed for the same lockfile, the way
 * worktrunk's `copy-ignored` and Claude Code's `.worktreeinclude` reuse
 * `node_modules`. One `clonefile(2)` per folder replaces tens of thousands of
 * file creations per `bun install`, which fseventsd and every file-system
 * watcher on the Mac would otherwise process. `bun install --frozen-lockfile`
 * still runs afterwards and repairs any difference.
 *
 * Each folder with its own Bun lockfile (the root and nested projects such
 * as CMS templates) has its own seed, keyed by its path and lockfile.
 */

const darwin =
	process.platform === "darwin"
		? dlopen("libSystem.B.dylib", {
				clonefile: {
					args: [FFIType.ptr, FFIType.ptr, FFIType.u32],
					returns: FFIType.i32,
				},
			}).symbols
		: undefined;

const CLONE_NOFOLLOW = 0x0001;
const LOCK_STALE_MS = 15 * 60_000;
const LOCKFILES = ["bun.lock", "bun.lockb"];
const SKIP = new Set([".git", "node_modules", ".compact-trash", ".worktrees"]);
const SEED_NAME = /^[a-f0-9]{32}$/;

function clone(source: string, target: string): boolean {
	return (
		darwin?.clonefile(
			ptr(Buffer.from(`${source}\0`)),
			ptr(Buffer.from(`${target}\0`)),
			CLONE_NOFOLLOW,
		) === 0
	);
}

export function dependencySeedsDir(configDir: string): string {
	return join(configDir, "dependency-seeds");
}

interface InstallRoot {
	/** Folder holding the lockfile, relative to the checkout ("" for root). */
	rel: string;
	key: string;
	/** `node_modules` folders this lockfile installs, relative to `rel`. */
	folders: string[];
}

/**
 * Every folder with a Bun lockfile and the `node_modules` folders it owns:
 * those below it that are neither inside another `node_modules` nor below a
 * nested lockfile.
 */
function installRoots(repo: string): InstallRoot[] {
	const roots: InstallRoot[] = [];
	const visit = (rel: string) => {
		const dir = rel ? join(repo, rel) : repo;
		const lock = LOCKFILES.find((name) => existsSync(join(dir, name)));
		if (!lock) return;
		let key: string;
		try {
			key = createHash("sha256")
				.update(`${process.platform}-${process.arch}\0${rel}\0`)
				.update(readFileSync(join(dir, lock)))
				.digest("hex")
				.slice(0, 32);
		} catch {
			return;
		}
		const root: InstallRoot = { rel, key, folders: [] };
		roots.push(root);
		const stack = [""];
		while (stack.length) {
			const sub = stack.pop()!;
			let entries: Dirent[];
			try {
				entries = readdirSync(sub ? join(dir, sub) : dir, {
					withFileTypes: true,
				});
			} catch {
				continue;
			}
			for (const entry of entries) {
				if (!entry.isDirectory()) continue;
				const child = sub ? `${sub}/${entry.name}` : entry.name;
				if (entry.name === "node_modules") root.folders.push(child);
				else if (SKIP.has(entry.name)) continue;
				else if (LOCKFILES.some((name) => existsSync(join(dir, child, name))))
					visit(rel ? `${rel}/${child}` : child);
				else stack.push(child);
			}
		}
		root.folders.sort();
	};
	visit("");
	return roots;
}

/**
 * Clones the matching seed into every install root of `repo` that has no
 * `node_modules` yet. Returns how many roots were seeded; on Linux, or when
 * nothing matches, it changes nothing.
 */
export function restoreDependencySeeds(
	repo: string,
	configDir: string,
): number {
	if (!darwin) return 0;
	const seeds = dependencySeedsDir(configDir);
	let restored = 0;
	for (const root of installRoots(repo)) {
		const dir = root.rel ? join(repo, root.rel) : repo;
		const seed = join(seeds, root.key);
		if (existsSync(join(dir, "node_modules")) || !existsSync(seed)) continue;
		let cloned = false;
		for (const rel of seedFolders(seed)) {
			const target = join(dir, rel);
			// A folder the checkout lacks belongs to an older layout.
			if (!existsSync(dirname(target)) || existsSync(target)) continue;
			if (!clone(join(seed, rel), target)) break;
			cloned = true;
		}
		if (!cloned) continue;
		const now = new Date();
		utimesSync(seed, now, now);
		restored++;
	}
	return restored;
}

/** `node_modules` folders saved in one seed, relative to it. */
function seedFolders(seed: string): string[] {
	const found: string[] = [];
	const stack = [""];
	while (stack.length) {
		const rel = stack.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(rel ? join(seed, rel) : seed, {
				withFileTypes: true,
			});
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const child = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.name === "node_modules") found.push(child);
			else stack.push(child);
		}
	}
	return found.sort();
}

/**
 * Saves the installed dependency folders of every install root in `repo`
 * that has no seed yet. Concurrent savers race on a lock folder, so one clone
 * is written and none is discarded. Call it only after a successful install;
 * `nestedOnly` skips the checkout's own root, whose lockfile a run may have
 * changed since the dispatcher installed it.
 */
export function saveDependencySeeds(
	repo: string,
	configDir: string,
	nestedOnly = false,
): number {
	if (!darwin) return 0;
	const seeds = dependencySeedsDir(configDir);
	let saved = 0;
	for (const root of installRoots(repo)) {
		if (nestedOnly && !root.rel) continue;
		const seed = join(seeds, root.key);
		if (!root.folders.includes("node_modules") || existsSync(seed)) continue;
		mkdirSync(seeds, { recursive: true, mode: 0o700 });
		const lock = `${seed}.lock`;
		try {
			mkdirSync(lock, { mode: 0o700 });
		} catch {
			try {
				if (Date.now() - statSync(lock).mtimeMs < LOCK_STALE_MS) continue;
				rmSync(lock, { recursive: true, force: true });
				mkdirSync(lock, { mode: 0o700 });
			} catch {
				continue;
			}
		}
		try {
			const dir = root.rel ? join(repo, root.rel) : repo;
			let complete = true;
			for (const rel of root.folders) {
				const target = join(lock, rel);
				mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
				if (!clone(join(dir, rel), target)) {
					complete = false;
					break;
				}
			}
			if (complete) {
				renameSync(lock, seed);
				saved++;
			}
		} finally {
			if (existsSync(lock)) rmSync(lock, { recursive: true, force: true });
		}
	}
	return saved;
}

/** Removes seeds no worktree has used for `maxAgeMs`. */
export function pruneDependencySeeds(
	configDir: string,
	now: number,
	maxAgeMs: number,
	apply = true,
): string[] {
	const seeds = dependencySeedsDir(configDir);
	let names: string[];
	try {
		names = readdirSync(seeds);
	} catch {
		return [];
	}
	const expired: string[] = [];
	for (const name of names) {
		const path = join(seeds, name);
		try {
			const age = now - statSync(path).mtimeMs;
			if (SEED_NAME.test(name) ? age < maxAgeMs : age < LOCK_STALE_MS) continue;
		} catch {
			continue;
		}
		expired.push(path);
		if (apply) rmSync(path, { recursive: true, force: true });
	}
	return expired;
}
