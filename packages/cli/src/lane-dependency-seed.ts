import { createHash, randomUUID } from "node:crypto";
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
import {
	dependencyCacheEntries,
	dependencySeedsDir,
	recordSpareSize,
	spareAllocatedBytes,
	SPARE_NAME,
	SPARES_PER_SEED,
	tryDependencyCacheLock,
} from "./lane-dependency-retention";
import { readRetentionConfig } from "./lane-retention-config";
import { statfsFreeBytes } from "./lane-retention-disk";
import { diskUsage, StorageBlocks } from "./storage-blocks";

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
 *
 * Deleting a checkout's dependency folders costs one file-system event per
 * file (about 165,000 for this repository) and frees almost nothing, since
 * the clone shares its blocks with the seed. So a checkout being removed or
 * compacted moves them aside as a spare (`<key>.spare-<id>`, a few renames),
 * and the next checkout with the same lockfile takes a spare before it
 * clones the seed.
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
/**
 * Projects installed on demand by the check that needs them, never when a run
 * checkout is provisioned. A change outside `apps/cms` has no use for the
 * CMS templates' dependencies, about 1 GB each.
 */
const ON_DEMAND_ROOT = /^apps\/cms\/templates(?:\/|$)/;
function sparesOf(seeds: string, key: string): string[] {
	try {
		return readdirSync(seeds).filter(
			(name) => SPARE_NAME.test(name) && name.startsWith(`${key}.spare-`),
		);
	} catch {
		return [];
	}
}

/**
 * Moves the folders of one claimed spare into `dir`, skipping any the
 * checkout already has or has no parent for, then drops what is left.
 */
function takeSpare(seeds: string, key: string, dir: string): boolean {
	for (const name of sparesOf(seeds, key)) {
		const claimed = join(seeds, `${name}.claimed-${process.pid}`);
		try {
			// The rename is the claim: a concurrent restorer gets ENOENT.
			renameSync(join(seeds, name), claimed);
		} catch {
			continue;
		}
		let moved = false;
		for (const rel of seedFolders(claimed)) {
			const target = join(dir, rel);
			if (!existsSync(dirname(target)) || existsSync(target)) continue;
			try {
				renameSync(join(claimed, rel), target);
				moved = true;
			} catch {
				break;
			}
		}
		rmSync(claimed, { recursive: true, force: true });
		if (moved) return true;
	}
	return false;
}

function clone(source: string, target: string): boolean {
	return (
		darwin?.clonefile(
			ptr(Buffer.from(`${source}\0`)),
			ptr(Buffer.from(`${target}\0`)),
			CLONE_NOFOLLOW,
		) === 0
	);
}

interface InstallRoot {
	/** Folder holding the lockfile, relative to the checkout ("" for root). */
	rel: string;
	key: string;
	/** `node_modules` folders this lockfile installs, relative to `rel`. */
	folders: string[];
}

export function dependencySeedKey(
	relativeRoot: string,
	lockfile: string,
): string {
	return createHash("sha256")
		.update(`${process.platform}-${process.arch}\0${relativeRoot}\0`)
		.update(readFileSync(lockfile))
		.digest("hex")
		.slice(0, 32);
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
			key = dependencySeedKey(rel, join(dir, lock));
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
				if (existsSync(join(dir, child, ".git"))) continue;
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
 * `node_modules` yet, except the on-demand projects. Returns how many roots
 * were seeded; on Linux, or when nothing matches, it changes nothing.
 */
export function restoreDependencySeeds(
	repo: string,
	configDir: string,
): number {
	if (!darwin) return 0;
	const lock = tryDependencyCacheLock(configDir);
	if (!lock) return 0;
	try {
		return restoreSeeds(repo, configDir);
	} finally {
		lock.release();
	}
}

function restoreSeeds(repo: string, configDir: string): number {
	const seeds = dependencySeedsDir(configDir);
	let restored = 0;
	for (const root of installRoots(repo)) {
		if (ON_DEMAND_ROOT.test(root.rel)) continue;
		const dir = root.rel ? join(repo, root.rel) : repo;
		const seed = join(seeds, root.key);
		if (existsSync(join(dir, "node_modules")) || !existsSync(seed)) continue;
		// Folders a spare lacks are still cloned from the seed below.
		let cloned = takeSpare(seeds, root.key, dir);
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
	const lock = tryDependencyCacheLock(configDir);
	if (!lock) return 0;
	try {
		return saveSeeds(repo, configDir, nestedOnly);
	} finally {
		lock.release();
	}
}

function saveSeeds(
	repo: string,
	configDir: string,
	nestedOnly: boolean,
): number {
	const seeds = dependencySeedsDir(configDir);
	if (
		statfsFreeBytes(configDir) <
		readRetentionConfig(process.env, configDir).freeDiskLowBytes
	)
		return 0;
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

/**
 * Moves the dependency folders of every install root in `repo` aside as a
 * spare, so removing the checkout does not delete them file by file. Only a
 * root whose lockfile already has a seed qualifies: that lockfile installed
 * cleanly here, and the next checkout installing it takes the spare. Call it
 * only once nothing runs in the checkout. Returns how many roots were moved.
 */
export function recycleDependencyFolders(
	repo: string,
	configDir: string,
): number {
	if (!darwin) return 0;
	const lock = tryDependencyCacheLock(configDir);
	if (!lock) return 0;
	try {
		return recycleFolders(repo, configDir);
	} finally {
		lock.release();
	}
}

function recycleFolders(repo: string, configDir: string): number {
	const seeds = dependencySeedsDir(configDir);
	const config = readRetentionConfig(process.env, configDir);
	if (statfsFreeBytes(configDir) < config.freeDiskLowBytes) return 0;
	let remaining = config.dependencySpareBudgetBytes;
	for (const entry of dependencyCacheEntries(configDir)) {
		if (entry.key) remaining -= spareAllocatedBytes(entry.path) ?? Infinity;
	}
	if (remaining <= 0) return 0;
	let recycled = 0;
	for (const root of installRoots(repo)) {
		if (
			!root.folders.includes("node_modules") ||
			!existsSync(join(seeds, root.key)) ||
			sparesOf(seeds, root.key).length >= SPARES_PER_SEED
		)
			continue;
		const dir = root.rel ? join(repo, root.rel) : repo;
		const blocks = new StorageBlocks(false, true);
		const bytes =
			4096 +
			root.folders.reduce(
				(total, rel) =>
					total + diskUsage(join(dir, rel), blocks, undefined, true).bytes,
				0,
			);
		if (bytes > remaining) continue;
		const spare = join(seeds, `${root.key}.spare-${randomUUID()}`);
		// Built under a name restorers ignore, then published with one rename.
		const staging = `${spare}.staging-${process.pid}`;
		try {
			for (const rel of root.folders) {
				const target = join(staging, rel);
				mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
				renameSync(join(dir, rel), target);
			}
			recordSpareSize(staging, bytes);
			renameSync(staging, spare);
			remaining -= bytes;
			recycled++;
		} catch {
			// Never publish a half-moved spare; what moved would have been
			// deleted with the checkout anyway.
			rmSync(staging, { recursive: true, force: true });
		}
	}
	return recycled;
}
