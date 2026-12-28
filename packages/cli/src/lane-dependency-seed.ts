import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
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
	retireCacheEntry,
	spareBytes,
	SPARES_PER_SEED,
	tryDependencyCacheLock,
	waitForDependencyCacheLock,
} from "./lane-dependency-retention";
import {
	installRoots,
	seedFolders,
	sparesOf,
} from "./lane-dependency-seed-discovery";
import { readRetentionConfig } from "./lane-retention-config";
import { MIN_FREE_DISK_BYTES, statfsFreeBytes } from "./lane-retention-disk";
import { diskUsage, StorageBlocks } from "./storage-blocks";

export { dependencySeedKey } from "./lane-dependency-seed-discovery";

/**
 * Fresh run worktrees start from a copy-on-write clone of the dependency
 * folders another worktree already installed for the same lockfile, the way
 * worktrunk's `copy-ignored` and Claude Code's `.worktreeinclude` reuse
 * `node_modules`. One `clonefile(2)` per package replaces tens of thousands of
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
const RECYCLE_LOCK_WAIT_MS = 3 * 60_000;
/**
 * Projects installed on demand by the check that needs them, never when a run
 * checkout is provisioned. A change outside `apps/cms` has no use for the
 * CMS templates' dependencies, about 1 GB each.
 */
const ON_DEMAND_ROOT = /^apps\/cms\/templates(?:\/|$)/;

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

function cloneEntry(source: string, target: string): boolean {
	return (
		darwin?.clonefile(
			ptr(Buffer.from(`${source}\0`)),
			ptr(Buffer.from(`${target}\0`)),
			CLONE_NOFOLLOW,
		) === 0
	);
}

/**
 * Clones a dependency folder one package at a time, including each entry of
 * Bun's `.bun` store. While `clonefile(2)` copies a folder, every rename on the
 * volume waits for it: one call for this repository's `node_modules` held them
 * for 6 to 34 s and stalled every runner on the Mac at once. Package by
 * package the longest wait is about half a second. On failure only whole
 * packages are missing, which `bun install` adds.
 */
function clone(source: string, target: string): boolean {
	try {
		mkdirSync(target);
		return readdirSync(source, { withFileTypes: true }).every((entry) => {
			const piece = entry.name === ".bun" && entry.isDirectory();
			return (piece ? clone : cloneEntry)(
				join(source, entry.name),
				join(target, entry.name),
			);
		});
	} catch {
		return false;
	}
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
	if (statfsFreeBytes(configDir) < MIN_FREE_DISK_BYTES) return 0;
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
	// Measuring reads every file, so do it before taking the lock others need.
	const roots = recyclableRoots(repo, configDir);
	if (!roots.length) return 0;
	// Giving up here means deleting every file, so wait for other jobs.
	const lock = waitForDependencyCacheLock(configDir, RECYCLE_LOCK_WAIT_MS);
	if (!lock) return 0;
	try {
		return recycleFolders(repo, configDir, roots);
	} finally {
		lock.release();
	}
}

function hasSpareSlot(seeds: string, key: string): boolean {
	return (
		existsSync(join(seeds, key)) &&
		sparesOf(seeds, key).length < SPARES_PER_SEED
	);
}

/** APFS keeps about this much bookkeeping per file or folder, shared or not. */
const METADATA_BYTES = 1024;

/**
 * Install roots another checkout could reuse, with the space each one takes.
 * A clone shares its file contents with the seed, so only what it holds alone
 * counts. Counting the shared 2 GB as well filled the budget with 18 spares
 * that took almost no space, and further checkouts were deleted file by file.
 */
function recyclableRoots(repo: string, configDir: string) {
	const seeds = dependencySeedsDir(configDir);
	return installRoots(repo)
		.filter(
			(root) =>
				root.folders.includes("node_modules") && hasSpareSlot(seeds, root.key),
		)
		.map((root) => {
			const dir = root.rel ? join(repo, root.rel) : repo;
			const blocks = new StorageBlocks(true);
			const bytes = root.folders.reduce((total, rel) => {
				const usage = diskUsage(join(dir, rel), blocks, undefined, true);
				return (
					total + usage.bytes + (usage.files + usage.dirs) * METADATA_BYTES
				);
			}, 4096);
			return { ...root, bytes };
		});
}

function recycleFolders(
	repo: string,
	configDir: string,
	roots: ReturnType<typeof recyclableRoots>,
): number {
	const seeds = dependencySeedsDir(configDir);
	const config = readRetentionConfig(process.env, configDir);
	if (statfsFreeBytes(configDir) < MIN_FREE_DISK_BYTES) return 0;
	let remaining = config.dependencySpareBudgetBytes;
	// Oldest first.
	const spares = dependencyCacheEntries(configDir).flatMap((entry) => {
		if (!entry.key) return [];
		const bytes = spareBytes(entry.path) ?? Infinity;
		remaining -= bytes;
		return [{ ...entry, bytes }];
	});
	// A spare without a size makes the free space unknown until the sweep.
	if (remaining === -Infinity) return 0;
	let recycled = 0;
	for (const root of roots) {
		// Another job may have filled the last slot while this one waited.
		if (!hasSpareSlot(seeds, root.key)) continue;
		const dir = root.rel ? join(repo, root.rel) : repo;
		const { bytes } = root;
		// Spares of another lockfile make room: once a lockfile changes, few or
		// no new checkouts can use its old spares, and they used to fill the
		// budget until every finished checkout was deleted file by file.
		const others = spares.filter(
			({ key, path }) => key !== root.key && existsSync(path),
		);
		const room = others.reduce((sum, { bytes }) => sum + bytes, remaining);
		if (bytes > room) continue;
		for (const other of others) {
			if (bytes <= remaining) break;
			retireCacheEntry(configDir, other.path);
			remaining += other.bytes;
		}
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
