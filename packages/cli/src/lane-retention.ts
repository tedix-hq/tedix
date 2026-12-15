import { execFile } from "node:child_process";
import { promisify } from "node:util";
import {
	closeSync,
	constants,
	copyFileSync,
	type Dirent,
	existsSync,
	fstatSync,
	ftruncateSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	readSync,
	renameSync,
	rmSync,
	statSync,
	statfsSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { cp, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import {
	diskUsageYielding,
	quickStorage,
	StorageBlocks,
} from "./storage-blocks";
import {
	runFolderSettled,
	runRecordOpen,
	tryRunFolderLock,
} from "./lane-run-guard";
import { kernelProcessCwd, kernelProcessTable } from "./process-facts";
import { unpushedLaneCommits } from "./lane-unpushed";
import {
	pruneDependencySeeds,
	recycleDependencyFolders,
	saveDependencySeeds,
} from "./lane-dependency-seed";
import { detachedGitEnv } from "../../../scripts/oss/git-env";

/**
 * Automatic cleanup of what runners leave under `~/.tedix`: regenerable
 * folders inside settled run worktrees are compacted an hour after a run
 * goes quiet, whole run folders expire three days after settling or seven
 * days idle (unpushed commits first land in a restore point kept 90 days),
 * and per-lane, runner and supervisor logs rotate at a size cap. Near the
 * runner's free-disk floor, settled run folders expire early, oldest first.
 * Every threshold lives in `~/.tedix/retention.json`.
 */

export const REGENERABLE_DIRECTORIES: ReadonlySet<string> = new Set([
	"node_modules",
	"dist",
	"build",
	"coverage",
	".next",
	".turbo",
	".vite",
	".cache",
	"target",
]);

export interface RetentionConfig {
	/** Settled run worktrees lose regenerable folders after this long quiet. */
	compactAfterMs: number;
	/** A settled run folder is removed after this long. */
	expireAfterMs: number;
	/** A deferred run whose Attempt ended is removed after this long idle. */
	idleMs: number;
	/** Restore points under `~/.tedix/restore-points` are kept this long. */
	restoreKeepMs: number;
	/** Log files rotate past this size. */
	logMaxBytes: number;
	/** Rotated generations kept per log (`name.log`, `name.log.1` …). */
	logKeepFiles: number;
	/** Archived run folders are deleted after this long. */
	archiveMaxAgeMs: number;
}

export const RETENTION_DEFAULTS: RetentionConfig = {
	compactAfterMs: 60 * 60_000,
	expireAfterMs: 3 * 24 * 60 * 60_000,
	idleMs: 7 * 24 * 60 * 60_000,
	restoreKeepMs: 90 * 24 * 60 * 60_000,
	logMaxBytes: 10 * 1024 * 1024,
	logKeepFiles: 10,
	archiveMaxAgeMs: 14 * 24 * 60 * 60_000,
};

const CONFIG_FILE = "retention.json";

export function tedixConfigDir(env: NodeJS.ProcessEnv): string {
	return env.TEDIX_CONFIG_DIR || join(homedir(), ".tedix");
}

/**
 * `~/.tedix/retention.json` overrides any subset of the defaults. Hours and
 * days are the units a person edits; every value must be positive.
 */
export function readRetentionConfig(
	env: NodeJS.ProcessEnv,
	configDir = tedixConfigDir(env),
): RetentionConfig {
	const config = { ...RETENTION_DEFAULTS };
	let raw: unknown;
	try {
		raw = JSON.parse(readFileSync(join(configDir, CONFIG_FILE), "utf8"));
	} catch {
		return config;
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw))
		return config;
	const file = raw as Record<string, unknown>;
	const positive = (key: string) => {
		const value = file[key];
		return typeof value === "number" && Number.isFinite(value) && value > 0
			? value
			: undefined;
	};
	const compact = positive("compactAfterHours");
	if (compact !== undefined) config.compactAfterMs = compact * 60 * 60_000;
	const expire = positive("expireAfterDays");
	if (expire !== undefined) config.expireAfterMs = expire * 24 * 60 * 60_000;
	const idle = positive("idleDays");
	if (idle !== undefined) config.idleMs = idle * 24 * 60 * 60_000;
	const restore = positive("restoreKeepDays");
	if (restore !== undefined) config.restoreKeepMs = restore * 24 * 60 * 60_000;
	const archive = positive("archiveDays");
	if (archive !== undefined)
		config.archiveMaxAgeMs = archive * 24 * 60 * 60_000;
	const logMax = positive("logMaxMB");
	if (logMax !== undefined) config.logMaxBytes = logMax * 1024 * 1024;
	const keep = file.logKeepFiles;
	if (typeof keep === "number" && Number.isInteger(keep) && keep >= 1)
		config.logKeepFiles = keep;
	return config;
}

/* Log rotation */

export interface Rotation {
	rotated: boolean;
	freed: number;
}

function logGenerations(path: string): string[] {
	const prefix = basename(path) + ".";
	try {
		return readdirSync(dirname(path))
			.filter(
				(name) =>
					name.startsWith(prefix) &&
					/^[1-9]\d*$/.test(name.slice(prefix.length)),
			)
			.map((name) => join(dirname(path), name));
	} catch {
		return [];
	}
}

/** Keep the tail without allocating a buffer the size of an oversized log. */
function logTail(fd: number, size: number, limit: number): Buffer {
	const length = Math.min(size, limit);
	const tail = Buffer.alloc(length);
	const read = readSync(fd, tail, 0, length, size - length);
	return tail.subarray(0, read);
}

function logStat(path: string) {
	try {
		const stat = lstatSync(path);
		if (stat.isFile() && stat.nlink === 1) return stat;
	} catch {}
}

/**
 * Copy the tail before truncating. An inherited append descriptor (launchd
 * or a dispatcher) must keep writing to the active path's inode.
 */
export function rotateLogFile(
	path: string,
	maxBytes: number,
	keepFiles: number,
	apply = true,
): Rotation {
	maxBytes = Math.max(1, Math.floor(maxBytes));
	const reclaim = new StorageBlocks(true);
	const active = logStat(path);
	const rotate = active !== undefined && active.size > maxBytes;
	let rotated = rotate;
	let freed = 0;
	for (const generation of logGenerations(path)) {
		const stat = logStat(generation);
		if (!stat) continue;
		const index = Number(generation.slice(path.length + 1));
		if (index > keepFiles || (rotate && index === keepFiles)) {
			freed += reclaim.bytes(generation, stat);
			if (apply) rmSync(generation);
			rotated = true;
		} else if (stat.size > maxBytes) {
			const bytes = reclaim.bytes(generation, stat);
			const limit = Math.max(1, Math.floor(maxBytes / 2));
			if (apply) {
				const fd = openSync(
					generation,
					constants.O_RDWR | constants.O_NOFOLLOW,
				);
				try {
					const tail = logTail(fd, fstatSync(fd).size, limit);
					// Keep the inode for writers left on a legacy generation.
					writeFileSync(fd, tail);
					ftruncateSync(fd, tail.length);
				} finally {
					closeSync(fd);
				}
			}
			freed += bytes - Math.ceil(limit / stat.blksize) * stat.blksize;
			rotated = true;
		}
	}
	if (rotate) {
		const bytes = reclaim.bytes(path, active);
		freed += bytes - Math.ceil(maxBytes / active.blksize) * active.blksize;
		if (apply) {
			const fd = openSync(path, constants.O_RDWR | constants.O_NOFOLLOW);
			try {
				const tail = logTail(fd, fstatSync(fd).size, maxBytes);
				for (let i = keepFiles - 1; i >= 1; i--) {
					const from = `${path}.${i}`;
					if (logStat(from)) renameSync(from, `${path}.${i + 1}`);
				}
				const backup = openSync(
					`${path}.1`,
					constants.O_WRONLY |
						constants.O_CREAT |
						constants.O_EXCL |
						constants.O_NOFOLLOW,
					0o600,
				);
				try {
					writeFileSync(backup, tail);
				} finally {
					closeSync(backup);
				}
				ftruncateSync(fd, 0);
			} finally {
				closeSync(fd);
			}
		}
	}
	return { rotated, freed: Math.max(0, freed) };
}

function rotateLogs(
	dir: string,
	match: RegExp,
	config: RetentionConfig,
	apply: boolean,
) {
	const rotations: Rotation[] = [];
	const bases = new Set<string>();
	try {
		for (const name of readdirSync(dir)) {
			const base = name.replace(/(\.log)\.\d+$/, "$1");
			if (match.test(base)) bases.add(base);
		}
	} catch {
		return rotations;
	}
	for (const base of bases)
		rotations.push(
			rotateLogFile(
				join(dir, base),
				config.logMaxBytes,
				config.logKeepFiles,
				apply,
			),
		);
	return rotations;
}

const SERVICE_LOG =
	/^(?:supervisor(?:\.launchd)?|dev\.tedix\.lane-serve\..*)\.log$/;

export function capServiceLogs(env: NodeJS.ProcessEnv) {
	const dir = tedixConfigDir(env);
	rotateLogs(dir, SERVICE_LOG, readRetentionConfig(env, dir), true);
}

/* Git helpers */

const gitRun = promisify(execFile);
const GIT_TIMEOUT = 60_000;

async function git(
	repo: string,
	args: string[],
): Promise<{ ok: boolean; stdout: string; code?: number }> {
	try {
		const { stdout } = await gitRun("git", ["-C", repo, ...args], {
			encoding: "utf8",
			timeout: GIT_TIMEOUT,
			maxBuffer: 64 * 1024 * 1024,
			env: detachedGitEnv(),
		});
		return { ok: true, stdout };
	} catch (error) {
		const failure = error as { code?: number; killed?: boolean };
		return {
			ok: false,
			stdout: "",
			code: failure.killed ? undefined : failure.code,
		};
	}
}

/** Runs one Git command with `input` on stdin. */
function gitWithInput(
	repo: string,
	args: string[],
	input: string,
): Promise<boolean> {
	return new Promise((done) => {
		const child = execFile(
			"git",
			["-C", repo, ...args],
			{ timeout: GIT_TIMEOUT, env: detachedGitEnv() },
			(error) => done(!error),
		);
		child.stdin?.on("error", () => {});
		child.stdin?.end(input);
	});
}

/**
 * Deletes the `refs/lane-evicted/*` restore points of one source repository
 * whose snapshot commit is older than `keepMs`, in one batched `update-ref`
 * that names each ref's expected value. Returns how many refs it deleted, or
 * would delete when `apply` is false. A ref that is not a commit is kept.
 */
async function pruneEvictedRefs(
	source: string,
	now: number,
	keepMs: number,
	apply: boolean,
): Promise<number> {
	const listed = await git(source, [
		"for-each-ref",
		"--format=%(objectname) %(committerdate:unix) %(refname)",
		"refs/lane-evicted/",
	]);
	if (!listed.ok) return 0;
	const expired: { sha: string; ref: string }[] = [];
	for (const line of listed.stdout.split("\n")) {
		const [sha, seconds, ...name] = line.split(" ");
		const committed = Number(seconds);
		if (!sha || !seconds || !Number.isFinite(committed) || !name.length)
			continue;
		if (now - committed * 1000 < keepMs) continue;
		expired.push({ sha, ref: name.join(" ") });
	}
	if (!expired.length || !apply) return expired.length;
	const script = `start\n${expired.map(({ sha, ref }) => `delete ${ref} ${sha}\n`).join("")}commit\n`;
	return (await gitWithInput(source, ["update-ref", "--stdin"], script))
		? expired.length
		: 0;
}

/** The source repositories the configured runners check work out from. */
function runnerSources(configDir: string): string[] {
	try {
		const raw = JSON.parse(
			readFileSync(join(configDir, "supervisor-runners.json"), "utf8"),
		);
		return (Array.isArray(raw?.runners) ? raw.runners : [])
			.map((runner: { repo?: unknown }) => runner?.repo)
			.filter((repo: unknown): repo is string => typeof repo === "string");
	} catch {
		return [];
	}
}

function alive(pid: number): boolean {
	try {
		process.kill(-pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/* Run folder classification */

const LIVE_PHASES = new Set(["preparing", "admitted", "running", "settling"]);
const TERMINAL_PHASES = new Set(["settled", "failed"]);
const EXPIRED_SUFFIX = /\.expired-\d+$/;
const RUN_CHECKOUT =
	/^(?:repo|task)(?:-\d+)?$|^repo\.orphan-|^lane-[a-f0-9-]{36}$/;
const LANE_LOG = /^(?:stdout|stderr)-\d+\.log$/;
const RECEIPT_NAME = /^([0-9a-fA-F-]{36})-(\d+)\.json$/;

interface RunReceipt {
	name: string;
	phase?: string;
	outcome?: string;
	pid?: number;
	repo?: string;
	mtimeMs: number;
	settledAt?: number;
}

function readReceipts(dispatcherDir: string): RunReceipt[] {
	const receipts: RunReceipt[] = [];
	let names: string[] = [];
	try {
		names = readdirSync(dispatcherDir);
	} catch {
		return receipts;
	}
	for (const name of names) {
		if (!RECEIPT_NAME.test(name)) continue;
		const path = join(dispatcherDir, name);
		let row: Record<string, unknown>;
		let mtimeMs: number;
		try {
			row = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
			mtimeMs = statSync(path).mtimeMs;
		} catch {
			continue;
		}
		receipts.push({
			name: name.slice(0, -".json".length),
			phase: typeof row.phase === "string" ? row.phase : undefined,
			outcome: typeof row.outcome === "string" ? row.outcome : undefined,
			pid: typeof row.pid === "number" ? row.pid : undefined,
			repo: typeof row.repo === "string" ? row.repo : undefined,
			mtimeMs,
			settledAt:
				typeof row.retentionSettledAt === "number"
					? row.retentionSettledAt
					: undefined,
		});
	}
	return receipts;
}

/** Newest mtime under `root`, pruning regenerable folders, `.git` and trash. */
function newestActivity(root: string): number {
	let newest = 0;
	let seen = 0;
	const stack = [root];
	while (stack.length && seen < 20_000) {
		const dir = stack.pop()!;
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (++seen > 20_000) return newest;
			const path = join(dir, entry.name);
			let mtimeMs: number;
			try {
				mtimeMs = lstatSync(path).mtimeMs;
			} catch {
				continue;
			}
			if (mtimeMs > newest) newest = mtimeMs;
			if (
				entry.isDirectory() &&
				entry.name !== ".git" &&
				!entry.name.startsWith(".compact-trash") &&
				!REGENERABLE_DIRECTORIES.has(entry.name)
			)
				stack.push(path);
		}
	}
	return newest;
}

function runDirectories(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

/** True when a process reports `root` (or inside it) as its working directory. */
async function pathInUse(root: string): Promise<boolean> {
	const canonical = resolve(root);
	const table = kernelProcessTable();
	if (!table) {
		// Without kernel facts any process could be inside; stay safe.
		return true;
	}
	for (const row of table) {
		if (row.pid === process.pid) continue;
		try {
			const cwd = kernelProcessCwd(row.pid);
			if (cwd === canonical || cwd?.startsWith(`${canonical}${sep}`))
				return true;
		} catch {}
	}
	return false;
}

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
async function worktreeSource(checkout: string): Promise<string | undefined> {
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
async function removeExpiredCheckout(
	checkout: string,
	source: string | undefined,
	refused: (reason: string) => void = () => {},
	inUse?: (destination: string) => boolean | Promise<boolean>,
	pressure = false,
): Promise<boolean> {
	if (!existsSync(join(checkout, ".git"))) return true;
	if (!source) {
		refused("git cannot name the source repository");
		return false;
	}
	const { cleanupLaneWorktree } = await import("./lane-worktree");
	return cleanupLaneWorktree(
		source,
		checkout,
		inUse,
		pressure ? "pressure" : true,
		refused,
	);
}

/** A non-Git run folder (`task`, `repo.orphan-*`) moved into restore-points. */
function stashRunFolder(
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

/** Why the disk pressure pass left a run folder in place. */
export type HeldReason =
	| "live"
	| "protected"
	| "unsettled"
	| "error"
	| "deferred";

export interface HeldRunFolder {
	/** The runner's dispatcher folder name. */
	runner: string;
	name: string;
	reason: HeldReason;
	/** The protection, the receipt phase or the error. */
	detail?: string;
	bytes: number;
	/** Of `bytes`, what node_modules, dist and the like hold, once fully measured. */
	regenerableBytes?: number;
}

export interface RetentionReport {
	compactedDirs: number;
	compactedBytes: number;
	expiredRuns: number;
	expiredBytes: number;
	restorePoints: number;
	rotatedFiles: number;
	/** Allocated bytes freed by rotation. */
	rotatedBytes: number;
	archivesDeleted: number;
	archivesBytes: number;
	restorePointsPruned: number;
	restorePointsBytes: number;
	/** `refs/lane-evicted` restore points older than `restoreKeepMs`. */
	evictedRefsPruned: number;
	/** Set when free disk was below the admission floor plus headroom. */
	pressure?: {
		freeBefore: number;
		freeAfter: number;
		target: number;
		expiredRuns: number;
		expiredBytes: number;
		/**
		 * Set when the target was not reached: every run folder the pass
		 * kept, largest first. `heldPartial` means measuring stopped early and
		 * the bytes are a lower bound.
		 */
		held?: HeldRunFolder[];
		heldPartial?: boolean;
	};
	/** Folders left for the next pass because the time budget ran out. */
	deferred: number;
	protectedRuns: string[];
	errors: string[];
}

/** Disk pressure expiry frees space until this much is free above the floor. */
export const PRESSURE_HEADROOM_BYTES = 50_000_000_000;
/** How long a pass that missed its target spends measuring what it kept. */
const HELD_MEASURE_MS = 120_000;

function statfsFreeBytes(path: string): number {
	const stats = statfsSync(path);
	return Number(stats.bavail) * Number(stats.bsize);
}

/** True when free disk is within the pressure headroom of the runner floor. */
export async function diskShort(env: NodeJS.ProcessEnv): Promise<boolean> {
	const { MIN_FREE_DISK_BYTES } = await import("./lane-worktree");
	const configDir = tedixConfigDir(env);
	const dispatchers = join(configDir, "dispatchers");
	try {
		return (
			statfsFreeBytes(existsSync(dispatchers) ? dispatchers : configDir) <
			MIN_FREE_DISK_BYTES + PRESSURE_HEADROOM_BYTES
		);
	} catch {
		return false;
	}
}

export interface RetentionOptions {
	env?: NodeJS.ProcessEnv;
	configDir?: string;
	now?: number;
	/** False plans only: nothing is moved or deleted. */
	apply?: boolean;
	/** Per-checkout liveness probe; defaults to the dispatcher's own. */
	inUseCheckout?: (destination: string) => boolean | Promise<boolean>;
	/** Free bytes on the disk holding `path`; defaults to statfs. */
	freeDiskBytes?: (path: string) => number;
	/**
	 * Epoch ms after which no new folder is started; the rest is counted as
	 * deferred. A folder already started finishes.
	 */
	deadline?: number;
	/** Called with the step the pass is starting, for progress logs. */
	progress?: (step: string) => void;
	/**
	 * Whether to measure the run folders a pass that missed its pressure
	 * target kept; a caller that would not log them skips the walk.
	 */
	measureHeld?: (pressure: NonNullable<RetentionReport["pressure"]>) => boolean;
}

interface RunnerPlan {
	runsDir: string;
	receipts: Map<string, RunReceipt>;
	liveNames: Set<string>;
	liveRunDirs: Set<string>;
}

function planRunner(dispatcherDir: string): RunnerPlan {
	const receipts = new Map<string, RunReceipt>();
	const liveNames = new Set<string>();
	const liveRunDirs = new Set<string>();
	const runsDir = resolve(join(dispatcherDir, "runs"));
	for (const receipt of readReceipts(dispatcherDir)) {
		receipts.set(receipt.name, receipt);
		const runPath = receipt.repo ? resolve(dirname(receipt.repo)) : undefined;
		const actualRun =
			runPath && dirname(runPath) === runsDir ? runPath : undefined;
		if (actualRun) receipts.set(basename(actualRun), receipt);
		if (
			!LIVE_PHASES.has(receipt.phase ?? "") &&
			!(receipt.pid && alive(receipt.pid))
		)
			continue;
		liveNames.add(receipt.name);
		if (actualRun) liveRunDirs.add(actualRun);
	}
	return {
		runsDir: join(dispatcherDir, "runs"),
		receipts,
		liveNames,
		liveRunDirs,
	};
}

function settledTime(receipt: RunReceipt | undefined): number | undefined {
	if (receipt && TERMINAL_PHASES.has(receipt.phase ?? ""))
		return receipt.settledAt ?? receipt.mtimeMs;
}

/**
 * Under disk pressure a deferred run whose Attempt already settled also
 * counts: its checkout only waits for a retry, which can provision again.
 */
function pressureSettledTime(
	receipt: RunReceipt | undefined,
): number | undefined {
	const settled = settledTime(receipt);
	if (settled !== undefined) return settled;
	if (
		receipt?.phase === "deferred" &&
		receipt.outcome &&
		receipt.settledAt !== undefined
	)
		return receipt.settledAt;
}

/**
 * The state of each run folder of one dispatcher, from its receipt: the
 * phase it recorded, `-stale` when a live phase has no live process,
 * `expired` for a folder retention set aside, `no-receipt` when none matches.
 */
export function runFolderStates(dispatcherDir: string): Map<string, string> {
	const plan = planRunner(dispatcherDir);
	const states = new Map<string, string>();
	for (const name of runDirectories(plan.runsDir)) {
		const receipt = plan.receipts.get(name);
		const phase = receipt?.phase ?? "no-receipt";
		states.set(
			name,
			EXPIRED_SUFFIX.test(name)
				? "expired"
				: receipt?.pid !== undefined &&
					  LIVE_PHASES.has(phase) &&
					  !alive(receipt.pid)
					? `${phase}-stale`
					: phase,
		);
	}
	return states;
}

/** Find deadlines newer than the last pass, without walking checkouts. */
export function nextRetentionDeadline(
	env: NodeJS.ProcessEnv,
	after: number,
	before: number,
): number {
	const configDir = tedixConfigDir(env);
	const config = readRetentionConfig(env, configDir);
	const dispatchers = join(configDir, "dispatchers");
	let next = before;
	for (const name of runDirectories(dispatchers)) {
		for (const receipt of readReceipts(join(dispatchers, name))) {
			const at = settledTime(receipt);
			if (at === undefined) continue;
			for (const delay of [config.compactAfterMs, config.expireAfterMs]) {
				const deadline = at + delay;
				if (deadline > after && deadline < next) next = deadline;
			}
		}
	}
	return next;
}

/**
 * One retention pass over `~/.tedix`: compaction, expiry, log rotation,
 * archive aging and restore-point pruning.
 */
export async function runRetention({
	env = process.env,
	configDir = tedixConfigDir(env),
	now = Date.now(),
	apply = true,
	inUseCheckout,
	freeDiskBytes = statfsFreeBytes,
	deadline = Number.POSITIVE_INFINITY,
	progress = () => {},
	measureHeld = () => true,
}: RetentionOptions = {}): Promise<RetentionReport> {
	const config = readRetentionConfig(env, configDir);
	const report: RetentionReport = {
		compactedDirs: 0,
		compactedBytes: 0,
		expiredRuns: 0,
		expiredBytes: 0,
		restorePoints: 0,
		rotatedFiles: 0,
		rotatedBytes: 0,
		archivesDeleted: 0,
		archivesBytes: 0,
		restorePointsPruned: 0,
		restorePointsBytes: 0,
		evictedRefsPruned: 0,
		deferred: 0,
		protectedRuns: [],
		errors: [],
	};
	const dispatchersDir = join(configDir, "dispatchers");
	const runners = runDirectories(dispatchersDir).map((name) =>
		join(dispatchersDir, name),
	);

	const blocks = new StorageBlocks(true);
	const countRotations = (rotations: Rotation[]) => {
		for (const rotation of rotations) {
			if (!rotation.rotated) continue;
			report.rotatedFiles++;
			report.rotatedBytes += rotation.freed;
		}
	};
	const rotateTurnLogs = (runDir: string, dirs: string[]) => {
		for (const child of dirs) {
			if (!RUN_CHECKOUT.test(child) && child !== ".compact-trash")
				countRotations(
					rotateLogs(join(runDir, child), LANE_LOG, config, apply),
				);
		}
	};
	// The supervisor keeps running while it cleans: scans and deletions of
	// run folders yield to its event loop instead of holding it for minutes.
	// A dry run's estimate stops at the deadline and undercounts.
	const measure = async (path: string, skip?: Set<string>) =>
		(await diskUsageYielding(path, blocks, skip, true, deadline)).bytes;
	const probe = existsSync(dispatchersDir) ? dispatchersDir : configDir;
	const freeNow = () => freeDiskBytes(probe);
	/**
	 * Bytes a removal frees. An applied pass reads the change in free disk:
	 * walking each run folder's dependency files first took minutes per run,
	 * and a pass over 144 runs did not finish. A dry run walks to estimate.
	 */
	const reclaim = async (path: string, remove: () => Promise<unknown>) => {
		if (!apply) return measure(path);
		const before = freeNow();
		await remove();
		return Math.max(0, freeNow() - before);
	};
	const sources = new Set(
		runnerSources(configDir).map((repo) => resolve(repo)),
	);
	const outOfTime = () => {
		if (Date.now() < deadline) return false;
		report.deferred++;
		return true;
	};
	/**
	 * Saves a restore point for what each checkout holds uniquely, then
	 * removes the run folder. Returns the bytes freed, or why it was kept.
	 * Under `pressure` a checkout kept for a retry goes too; the retry
	 * restores the saved work.
	 */
	const expireRun = async (
		runsDir: string,
		name: string,
		runDir: string,
		dirs: string[],
		plannedCompaction: Set<string>,
		pressure = false,
	): Promise<number | { kept: string }> => {
		const unconfirmed = { kept: "run is not settled or is retained for retry" };
		const settled = () => {
			if (runFolderSettled(runDir, pressure)) return true;
			report.protectedRuns.push(`${name}: ${unconfirmed.kept}`);
			return false;
		};
		if (!settled()) return unconfirmed;
		const skip = new Set(plannedCompaction);
		const checkouts: { path: string; source: string }[] = [];
		const stash: string[] = [];
		for (const child of dirs) {
			if (!RUN_CHECKOUT.test(child)) continue;
			const checkout = join(runDir, child);
			if (existsSync(join(checkout, ".git"))) {
				const source = await worktreeSource(checkout);
				if (!source || !(await git(checkout, ["rev-parse", "HEAD"])).ok)
					throw new Error(`Cannot read Git worktree ${child}`);
				sources.add(source);
				if (apply && (await createRestorePoint(checkout, name, configDir)))
					report.restorePoints++;
				checkouts.push({ path: checkout, source });
			} else if (readdirSync(checkout).length) {
				skip.add(checkout);
				stash.push(checkout);
			}
		}
		const before = apply ? freeNow() : 0;
		const estimate = apply ? 0 : await measure(runDir, skip);
		if (apply) {
			for (const { path, source } of checkouts) {
				let kept = `${basename(path)}: the checkout must be kept`;
				if (
					!(await removeExpiredCheckout(
						path,
						source,
						(reason) => {
							kept = `${basename(path)}: ${reason}`;
							report.protectedRuns.push(`${name}: ${kept}`);
						},
						inUseCheckout,
						pressure,
					))
				)
					return { kept };
			}
			if (!settled()) return unconfirmed;
			for (const path of stash) {
				stashRunFolder(path, name, configDir, now);
				report.restorePoints++;
			}
			if (!settled()) return unconfirmed;
			const expired = join(runsDir, `${name}.expired-${now}`);
			renameSync(runDir, expired);
			await rm(expired, { recursive: true, force: true });
		}
		const bytes = apply ? Math.max(0, freeNow() - before) : estimate;
		report.expiredRuns++;
		report.expiredBytes += bytes;
		return bytes;
	};
	const pressureCandidates: {
		runsDir: string;
		name: string;
		runDir: string;
		settledAt: number;
	}[] = [];
	/** Run folders the pressure pass keeps, by path, and why. */
	const pressureKept = new Map<
		string,
		{ runsDir: string; name: string; reason: HeldReason; detail?: string }
	>();
	for (const dispatcherDir of runners) {
		const plan = planRunner(dispatcherDir);
		for (const name of runDirectories(plan.runsDir)) {
			const runDir = join(plan.runsDir, name);
			if (EXPIRED_SUFFIX.test(name)) continue;
			const receipt = plan.receipts.get(name);
			const keep = (reason: HeldReason, detail?: string) =>
				pressureKept.set(runDir, {
					runsDir: plan.runsDir,
					name,
					reason,
					detail,
				});
			if (plan.liveNames.has(name) || plan.liveRunDirs.has(resolve(runDir))) {
				// A receipt left in a live phase by a process that is gone keeps
				// its folder too; say so, it is the case an operator can act on.
				keep(
					"live",
					[
						receipt?.phase && `phase ${receipt.phase}`,
						receipt?.pid !== undefined &&
							(alive(receipt.pid) ? "process running" : "process gone"),
					]
						.filter(Boolean)
						.join(", ") || undefined,
				);
				continue;
			}
			const settledAt = pressureSettledTime(receipt);
			if (settledAt !== undefined)
				pressureCandidates.push({
					runsDir: plan.runsDir,
					name,
					runDir,
					settledAt,
				});
			else
				keep(
					"unsettled",
					receipt
						? `phase ${receipt.phase ?? "unknown"}${receipt.outcome ? `, outcome ${receipt.outcome}` : ""}`
						: "no receipt",
				);
		}
	}
	/** Run folders the pressure pass already expired (planned, in a dry run). */
	const relieved = new Set<string>();
	/**
	 * When free disk is within the headroom of the admission floor, expire
	 * settled run folders before their deadline, oldest first, until the
	 * headroom is back, including checkouts kept for a retry. Unpushed and
	 * uncommitted work is saved first, exactly as for a run past its deadline.
	 */
	const relieveDiskPressure = async () => {
		const { MIN_FREE_DISK_BYTES } = await import("./lane-worktree");
		const target = MIN_FREE_DISK_BYTES + PRESSURE_HEADROOM_BYTES;
		const planned = () =>
			apply
				? 0
				: report.compactedBytes + report.expiredBytes + report.archivesBytes;
		const free = () => freeNow() + planned();
		const freeBefore = free();
		if (freeBefore >= target) return;
		const pressure: NonNullable<RetentionReport["pressure"]> = {
			freeBefore,
			freeAfter: freeBefore,
			target,
			expiredRuns: 0,
			expiredBytes: 0,
		};
		report.pressure = pressure;
		pressureCandidates.sort((a, b) => a.settledAt - b.settledAt);
		for (const { runsDir, name, runDir } of pressureCandidates) {
			if (pressure.freeAfter >= target) break;
			let lock;
			const keep = (reason: HeldReason, detail: string) =>
				pressureKept.set(runDir, { runsDir, name, reason, detail });
			if (outOfTime()) {
				keep("deferred", "time budget reached");
				continue;
			}
			progress(`expiring ${name} under disk pressure`);
			try {
				if (
					apply &&
					!(lock = tryRunFolderLock(dirname(runsDir), name.slice(0, 36)))
				) {
					keep("protected", "another process holds its run lock");
					continue;
				}
				if (await pathInUse(runDir)) {
					report.protectedRuns.push(`${name}: a process still uses it`);
					keep("protected", "a process still uses it");
					continue;
				}
				const bytes = await expireRun(
					runsDir,
					name,
					runDir,
					runDirectories(runDir),
					new Set(),
					true,
				);
				if (typeof bytes !== "number") {
					keep("protected", bytes.kept);
					continue;
				}
				relieved.add(runDir);
				pressure.expiredRuns++;
				pressure.expiredBytes += bytes;
			} catch (error) {
				const message = (error as Error).message?.slice(0, 200);
				report.errors.push(`${name}: ${message}`);
				keep("error", message);
			} finally {
				lock?.release();
			}
			pressure.freeAfter = free();
		}
		if (pressure.freeAfter >= target) return;
		const kept = [...pressureKept].map(
			([runDir, { runsDir, name, reason, detail }]) => ({
				runDir,
				folder: {
					runner: basename(dirname(runsDir)),
					name,
					reason,
					...(detail ? { detail } : {}),
					bytes: 0,
				} as HeldRunFolder,
			}),
		);
		pressure.held = kept.map(({ folder }) => folder);
		if (!measureHeld(pressure)) return;
		progress("measuring what disk pressure could not expire");
		const started = Date.now();
		const byRunsDir = new Map<string, Set<string>>();
		for (const { runsDir, name } of pressureKept.values())
			byRunsDir.set(runsDir, (byRunsDir.get(runsDir) ?? new Set()).add(name));
		/**
		 * Two walks: one that counts regenerable folders without entering them
		 * gives every run folder a floor within seconds, then a full walk, which
		 * took a minute for 158 GiB of run folders, fills in as much as the
		 * budget allows.
		 */
		const walk = async (unwalked: ReadonlySet<string>, deadline: number) => {
			const sizes = new Map<string, { bytes: number; partial?: boolean }>();
			for (const [runsDir, names] of byRunsDir)
				for (const area of (
					await quickStorage(runsDir, { unwalked, deadline, only: names })
				).areas)
					sizes.set(join(runsDir, area.name), area);
			return sizes;
		};
		const floor = await walk(
			REGENERABLE_DIRECTORIES,
			started + HELD_MEASURE_MS / 4,
		);
		const full = await walk(new Set(), started + HELD_MEASURE_MS);
		let partial = false;
		for (const { runDir, folder } of kept) {
			const base = floor.get(runDir);
			const all = full.get(runDir);
			if (all && !all.partial) {
				folder.bytes = all.bytes;
				if (base && !base.partial)
					folder.regenerableBytes = Math.max(0, all.bytes - base.bytes);
				continue;
			}
			partial = true;
			folder.bytes = Math.max(base?.bytes ?? 0, all?.bytes ?? 0);
		}
		pressure.held.sort((a, b) => b.bytes - a.bytes);
		pressure.heldPartial = partial;
	};
	// Oldest settled runs go first when the disk is short: a sweep over every
	// run folder can take longer than the disk has.
	progress("checking free disk");
	await relieveDiskPressure();
	for (const dispatcherDir of runners) {
		const plan = planRunner(dispatcherDir);
		const archiveDir = join(dispatcherDir, "archive");
		for (const name of runDirectories(plan.runsDir)) {
			const runDir = join(plan.runsDir, name);
			let lock;
			if (relieved.has(runDir)) continue;
			if (outOfTime()) continue;
			progress(`run folder ${name}`);
			try {
				if (EXPIRED_SUFFIX.test(name)) {
					const originalName = name.replace(EXPIRED_SUFFIX, "");
					const originalRun = join(plan.runsDir, originalName);
					if (
						apply &&
						!(lock = tryRunFolderLock(dispatcherDir, originalName.slice(0, 36)))
					)
						continue;
					let protectedReason: string | undefined;
					let removed = false;
					const bytes = await reclaim(runDir, async () => {
						if (apply && runRecordOpen(originalRun)) {
							protectedReason = "run is not settled or is retained for retry";
							return;
						}
						if (apply && (await pathInUse(runDir))) {
							protectedReason = "a process still uses it";
							return;
						}
						if (apply && runRecordOpen(originalRun)) {
							protectedReason = "run is not settled or is retained for retry";
							return;
						}
						await rm(runDir, { recursive: true, force: true });
						removed = true;
					});
					if (apply && !removed) {
						if (protectedReason)
							report.protectedRuns.push(`${name}: ${protectedReason}`);
						continue;
					}
					report.expiredRuns++;
					report.expiredBytes += bytes;
					continue;
				}
				if (plan.liveNames.has(name) || plan.liveRunDirs.has(resolve(runDir)))
					continue;
				const receipt = plan.receipts.get(name);
				if (!receipt) continue;
				const settledAt = settledTime(receipt);
				const activity =
					settledAt ?? Math.max(newestActivity(runDir), receipt.mtimeMs);
				const compact = now - activity >= config.compactAfterMs;
				const expire =
					settledAt !== undefined
						? now - settledAt >= config.expireAfterMs
						: now - activity >= config.idleMs;
				if (compact || expire) {
					if (
						apply &&
						!(lock = tryRunFolderLock(dispatcherDir, name.slice(0, 36)))
					)
						continue;
					if (!runFolderSettled(runDir)) continue;
					if (await pathInUse(runDir)) {
						report.protectedRuns.push(`${name}: a process still uses it`);
						continue;
					}
				}
				const dirs = runDirectories(runDir);
				const plannedCompaction = new Set<string>();
				if (compact) {
					const trash = join(runDir, ".compact-trash");
					if (existsSync(trash)) {
						report.compactedBytes += await reclaim(trash, () =>
							rm(trash, { recursive: true, force: true }),
						);
						if (!apply) plannedCompaction.add(trash);
					}
					for (const child of dirs) {
						const checkout = join(runDir, child);
						if (
							!RUN_CHECKOUT.test(child) ||
							!existsSync(join(checkout, ".git"))
						)
							continue;
						// Keep what check scripts installed (nested projects such as
						// CMS templates) so the next run clones it instead, then move
						// the dependency folders aside rather than delete each file.
						if (apply)
							try {
								saveDependencySeeds(checkout, configDir, true);
								recycleDependencyFolders(checkout, configDir);
							} catch {}
						const result = await compactRegenerableDirs(
							checkout,
							runDir,
							apply,
							blocks,
							plannedCompaction,
							freeNow,
							deadline,
						);
						report.compactedDirs += result.dirs;
						report.compactedBytes += result.bytes;
					}
				}
				if (expire) {
					await expireRun(plan.runsDir, name, runDir, dirs, plannedCompaction);
					continue;
				}
				rotateTurnLogs(runDir, dirs);
			} catch (error) {
				report.errors.push(
					`${name}: ${(error as Error).message?.slice(0, 200)}`,
				);
			} finally {
				lock?.release();
			}
		}

		for (const name of runDirectories(archiveDir)) {
			const path = join(archiveDir, name);
			const separator = name.lastIndexOf("-");
			const stamp = Number(name.slice(separator + 1));
			const runName = name.slice(0, separator);
			const receipt = plan.receipts.get(runName);
			const settledAt = settledTime(receipt);
			const expiresAt =
				settledAt === undefined
					? (stamp > 0 ? stamp : statSync(path).mtimeMs) +
						config.archiveMaxAgeMs
					: settledAt + config.expireAfterMs;
			if (now < expiresAt) {
				rotateTurnLogs(path, runDirectories(path));
				continue;
			}
			if (outOfTime()) continue;
			progress(`archive ${name}`);
			const lock = apply
				? tryRunFolderLock(dispatcherDir, runName.slice(0, 36))
				: undefined;
			if (apply && !lock) continue;
			try {
				const runDir = join(plan.runsDir, runName);
				if (apply && runRecordOpen(runDir)) continue;
				if (await pathInUse(path)) continue;
				if (apply && runRecordOpen(runDir)) continue;
				report.archivesBytes += await reclaim(path, () =>
					rm(path, { recursive: true, force: true }),
				);
				report.archivesDeleted++;
			} finally {
				lock?.release();
			}
		}
	}

	progress("rotating logs");
	countRotations(rotateLogs(configDir, SERVICE_LOG, config, apply));
	pruneDependencySeeds(configDir, now, config.expireAfterMs, apply);

	const pointsDir = restorePointsDir(configDir);
	if (existsSync(pointsDir)) {
		for (const name of readdirSync(pointsDir)) {
			const path = join(pointsDir, name);
			const stat = lstatSync(path);
			if (now - stat.mtimeMs < config.restoreKeepMs) continue;
			if (outOfTime()) continue;
			progress(`restore point ${name}`);
			report.restorePointsBytes += await reclaim(path, () =>
				rm(path, { recursive: true, force: true }),
			);
			report.restorePointsPruned++;
		}
	}
	const repos = new Set<string>();
	for (const source of sources) {
		try {
			repos.add(realpathSync(source));
		} catch {}
	}
	for (const source of repos) {
		if (outOfTime()) continue;
		progress(`evicted refs ${source}`);
		report.evictedRefsPruned += await pruneEvictedRefs(
			source,
			now,
			config.restoreKeepMs,
			apply,
		);
	}
	return report;
}
