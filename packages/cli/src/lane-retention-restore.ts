import {
	constants,
	copyFileSync,
	type Dirent,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readlinkSync,
	renameSync,
	rmSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { cp, rm } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { git } from "./lane-retention-git";
import { REGENERABLE_DIRECTORIES } from "./lane-retention-config";
import { unpushedLaneCommits } from "./lane-unpushed";
import { diskUsageYielding, StorageBlocks } from "./storage-blocks";

/* Compaction */

/**
 * Regenerable folders inside one settled run worktree: the name must be on
 * the list, `git check-ignore` must claim it, and `git ls-files` must find no
 * tracked file under it. Each approved folder is renamed into a same-disk
 * trash folder inside the run first, then deleted.
 */
async function regenerableDirs(repo: string): Promise<string[]> {
	const probe = await git(repo, ["rev-parse", "--git-dir"]);
	if (!probe.ok) return [];
	const candidates: string[] = [];
	const stack = [""];
	while (stack.length) {
		const rel = stack.pop()!;
		const abs = rel ? join(repo, rel) : repo;
		let entries: Dirent[];
		try {
			entries = readdirSync(abs, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (!entry.isDirectory()) continue;
			const childRel = rel ? `${rel}/${entry.name}` : entry.name;
			// The outer checkout's ignore rules cannot identify what is
			// regenerable inside a different checkout.
			if (entry.name === ".git" || existsSync(join(abs, entry.name, ".git")))
				continue;
			if (REGENERABLE_DIRECTORIES.has(entry.name)) {
				candidates.push(childRel);
				continue;
			}
			stack.push(childRel);
		}
	}
	if (!candidates.length) return [];
	const approved: string[] = [];
	for (const rel of candidates) {
		// Exit 0 means ignored; exit 1 means not ignored; anything else is an
		// error and the folder stays.
		const ignored = await git(repo, ["check-ignore", "-q", "--", rel]);
		if (!ignored.ok) continue;
		const tracked = await git(repo, ["ls-files", "-z", "--", rel]);
		if (!tracked.ok || tracked.stdout) continue;
		approved.push(rel);
	}
	return approved;
}

/**
 * With `freeBytes`, an applied compaction reports the change in free disk
 * instead of walking every dependency file it removes.
 */
export async function compactRegenerableDirs(
	repo: string,
	runDir: string,
	apply = true,
	blocks = new StorageBlocks(true),
	skip = new Set<string>(),
	freeBytes?: () => number,
	deadline?: number,
): Promise<{ dirs: number; bytes: number }> {
	const approved = await regenerableDirs(repo);
	const trash = join(runDir, ".compact-trash");
	const delta = apply && freeBytes !== undefined;
	const before = delta ? freeBytes() : 0;
	let bytes = 0;
	let moved = 0;
	try {
		for (const rel of approved) {
			const source = join(repo, rel);
			const target = join(trash, rel);
			if (apply) {
				mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
				renameSync(source, target);
			} else skip.add(source);
			if (!delta)
				bytes += (
					await diskUsageYielding(
						apply ? target : source,
						blocks,
						undefined,
						true,
						deadline,
					)
				).bytes;
			moved++;
		}
	} finally {
		if (apply) await rm(trash, { recursive: true, force: true });
	}
	if (delta) bytes = Math.max(0, freeBytes() - before);
	return { dirs: moved, bytes };
}

/* Restore points */

export function restorePointsDir(configDir: string): string {
	return join(configDir, "restore-points");
}

/**
 * Saves what an expiring checkout still holds uniquely: a Git bundle of HEAD
 * (which carries every unpushed commit), a binary patch of uncommitted
 * changes, and the non-ignored untracked paths. Returns the manifest path,
 * or undefined when nothing needed saving. The point name is deterministic
 * per run and checkout so a refused removal does not pile up duplicates.
 */
export async function createRestorePoint(
	checkout: string,
	runName: string,
	configDir: string,
): Promise<string | undefined> {
	const unpushed = await unpushedLaneCommits(checkout);
	const status = await git(checkout, [
		"status",
		"--porcelain",
		"-z",
		"--untracked-files=all",
	]);
	if (!status.ok)
		throw new Error("Cannot read changes to save in a restore point");
	const dirty = status.stdout.length > 0;
	if (unpushed.length === 0 && !dirty) return;
	const dir = restorePointsDir(configDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const base = `${runName}-${basename(checkout)}`;
	const manifest: Record<string, unknown> = {
		version: 1,
		run: runName,
		checkout,
		createdAt: new Date().toISOString(),
		unpushedCommits: unpushed,
	};
	if (unpushed.length) {
		const bundle = join(dir, `${base}.bundle`);
		const packed = await git(checkout, ["bundle", "create", bundle, "HEAD"]);
		if (!packed.ok) throw new Error("Cannot write the required Git bundle");
		const verified = await git(checkout, ["bundle", "verify", bundle]);
		const heads = await git(checkout, ["bundle", "list-heads", bundle, "HEAD"]);
		if (
			!verified.ok ||
			!heads.ok ||
			heads.stdout.trim() !== `${unpushed[0]} HEAD`
		)
			throw new Error("Cannot verify HEAD in the required Git bundle");
		manifest.bundle = basename(bundle);
	}
	if (dirty) {
		const patch = await git(checkout, ["diff", "HEAD", "--binary"]);
		if (!patch.ok)
			throw new Error("Cannot read the patch for the restore point");
		if (patch.stdout) {
			const path = join(dir, `${base}.patch`);
			writeFileSync(path, patch.stdout, { mode: 0o600 });
			manifest.patch = basename(path);
		}
		const untracked = await git(checkout, [
			"ls-files",
			"-z",
			"--others",
			"--exclude-standard",
		]);
		if (!untracked.ok)
			throw new Error("Cannot list untracked files for the restore point");
		// A half-removed checkout can lose its .gitignore; its dependency
		// folders then list as untracked, and copying 66k node_modules files
		// one by one stalled a retention pass for over ten minutes. Git lists
		// nested checkouts with a trailing slash. They may hold unique work
		// even when their path includes a name like "build".
		const files = untracked.stdout
			.split("\0")
			.filter(
				(rel) =>
					rel &&
					(rel.endsWith("/") ||
						!rel.split("/").some((part) => REGENERABLE_DIRECTORIES.has(part))),
			);
		if (files.length) {
			const filesDir = join(dir, `${base}-files`);
			const staged = mkdtempSync(join(dir, `${base}-files.tmp-`));
			try {
				for (const rel of files) {
					const source = join(checkout, rel);
					const target = join(staged, rel);
					const stat = lstatSync(source);
					mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
					if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
					else if (stat.isFile()) copyFileSync(source, target);
					else if (stat.isDirectory() && rel.endsWith("/")) {
						const gitDir = join(source, ".git");
						if (
							!lstatSync(gitDir, { throwIfNoEntry: false })?.isDirectory() ||
							existsSync(join(gitDir, "commondir")) ||
							existsSync(join(gitDir, "objects", "info", "alternates"))
						)
							throw new Error(
								`Cannot save nested checkout ${rel}: its Git data is external`,
							);
						// Keep the index, refs and working files together. Copying a
						// .git pointer alone would leave an unusable restore point.
						await cp(source, target, {
							recursive: true,
							verbatimSymlinks: true,
							mode: constants.COPYFILE_FICLONE,
						});
					} else throw new Error(`Cannot save untracked path ${rel}`);
				}
				rmSync(filesDir, { recursive: true, force: true });
				renameSync(staged, filesDir);
				manifest.untrackedFiles = files.length;
			} finally {
				rmSync(staged, { recursive: true, force: true });
			}
		}
	}
	const path = join(dir, `${base}.json`);
	writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, {
		mode: 0o600,
	});
	return path;
}

/* Expiry */

/**
 * The source repository a lane worktree belongs to: its git common dir is
 * `<source>/.git`, so the source is one level up. Undefined when Git cannot
 * say, which keeps the run protected.
 */
export async function worktreeSource(
	checkout: string,
): Promise<string | undefined> {
	const common = await git(checkout, [
		"rev-parse",
		"--path-format=absolute",
		"--git-common-dir",
	]);
	if (!common.ok || !common.stdout) return;
	const dir = common.stdout.trim();
	return basename(dir) === ".git" ? dirname(dir) : undefined;
}

/**
 * Removes one checkout of an expired run after its restore point exists.
 * `cleanupLaneWorktree` snapshots uncommitted work and unpushed commits into
 * `refs/lane-evicted/*` in the source repository and removes the worktree
 * only when nothing live uses it; evict is safe because the run is days past
 * settling. Returns false when the checkout must be kept.
 */
export async function removeExpiredCheckout(
	checkout: string,
	source: string | undefined,
	refused: (reason: string) => void = () => {},
	inUse?: (destination: string) => boolean | Promise<boolean>,
	pressure = false,
	endedTime?: Parameters<
		typeof import("./lane-worktree-cleanup").cleanupLaneWorktree
	>[7],
): Promise<boolean> {
	if (!existsSync(join(checkout, ".git"))) return true;
	if (!source) {
		refused("git cannot name the source repository");
		return false;
	}
	const { cleanupLaneWorktree } = await import("./lane-worktree-cleanup");
	return cleanupLaneWorktree(
		source,
		checkout,
		inUse,
		pressure ? "pressure" : true,
		refused,
		undefined,
		undefined,
		endedTime,
	);
}

/** A non-Git run folder (`task`, `repo.orphan-*`) moved into restore-points. */
export function stashRunFolder(
	checkout: string,
	runName: string,
	configDir: string,
	now: number,
) {
	const dir = restorePointsDir(configDir);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const target = join(dir, `${runName}-${basename(checkout)}`);
	if (existsSync(target)) throw new Error("Restore point already exists");
	renameSync(checkout, target);
	utimesSync(target, new Date(now), new Date(now));
}
