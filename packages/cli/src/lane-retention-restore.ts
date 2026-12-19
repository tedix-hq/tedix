import {
	constants,
	copyFileSync,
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
import { cp } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import {
	regenerableDirs,
	selfContainedCheckout,
} from "./lane-retention-generated";
import { git } from "./lane-retention-git";
import { unpushedLaneCommits } from "./lane-unpushed";

export function restorePointsDir(configDir: string): string {
	return join(configDir, "restore-points");
}

/**
 * Saves what an expiring checkout still holds uniquely: a Git bundle of HEAD
 * (which carries every unpushed commit), a binary patch of uncommitted
 * changes, and the non-ignored untracked paths. Returns the manifest path,
 * or undefined when nothing needed saving. An existing point is never
 * overwritten: a retry can have different changes at the same checkout path.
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
	const stem = `${runName}-${basename(checkout)}`;
	const base = [".json", ".bundle", ".patch", "-files"].some((suffix) =>
		lstatSync(join(dir, `${stem}${suffix}`), { throwIfNoEntry: false }),
	)
		? `${stem}-${randomUUID()}`
		: stem;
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
		const files = untracked.stdout.split("\0").filter(Boolean);
		if (files.length) {
			const filesDir = join(dir, `${base}-files`);
			const staged = mkdtempSync(join(dir, `${base}-files.tmp-`));
			try {
				for (const rel of files) {
					const source = resolve(checkout, rel);
					const target = join(staged, rel);
					const stat = lstatSync(source);
					mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
					if (stat.isSymbolicLink()) symlinkSync(readlinkSync(source), target);
					else if (stat.isFile()) copyFileSync(source, target);
					else if (stat.isDirectory() && rel.endsWith("/")) {
						if (!selfContainedCheckout(source))
							throw new Error(
								`Cannot save nested checkout ${rel}: its Git data is external`,
							);
						// Keep the index, refs and working files together. Copying a
						// .git pointer alone would leave an unusable restore point.
						const reproducible = new Set<string>();
						for await (const path of regenerableDirs(source, Infinity, true))
							reproducible.add(path);
						await cp(source, target, {
							recursive: true,
							verbatimSymlinks: true,
							preserveTimestamps: true,
							filter: (path) => !reproducible.has(path),
							mode: constants.COPYFILE_FICLONE,
						});
					} else throw new Error(`Cannot save untracked path ${rel}`);
				}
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
		true,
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
