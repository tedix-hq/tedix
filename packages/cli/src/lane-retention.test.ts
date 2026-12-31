import { saveComputerLimits } from "./computer-limits";
import { execFileSync, spawn } from "node:child_process";
import {
	cpSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import { LANE_WORKTREE_LOCK_REASON } from "./lane-worktree-registration";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { runRetention } from "./lane-retention";
import { capServiceLogs } from "./lane-retention-logs";
import { createRestorePoint } from "./lane-retention-restore";
import {
	removeRestorePoint,
	restoreStoreEntries,
	trimRestoreStore,
} from "./lane-restore-store";
import { archiveReceipt, activeReceiptPath } from "./lane-receipt-archive";
import { readLaneReceipts } from "./lane-receipt-io";
import { RunMaintenance } from "./lane-run-maintenance";
import { tryRunFolderLock } from "./lane-run-guard";
import { beginFileLock } from "./local-file-lock";
import { runStorageCommand } from "./storage";
import {
	dependencySeedsDir,
	recordSpareSize,
	tryDependencyCacheLock,
} from "./lane-dependency-retention";
import { preflightRunnerStorage } from "./runner-storage-preflight";
import { dependencySeedKey } from "./lane-dependency-seed";

afterEach(() =>
	saveComputerLimits({ workspace: "test", organization: "org_test" }, null),
);

/**
 * MUST spawn git with {@link detachedGitEnv}: the pre-push hook runs suites
 * with `GIT_DIR` pointing at the real repository, and a child git that
 * inherits it ignores its own `cwd`.
 *
 * `git commit` otherwise leaves a detached `git maintenance` running in the
 * checkout. On a busy Mac it outlives the commit, and retention then rightly
 * keeps the folder because a process still uses it.
 */
function git(cwd: string, args: string[]): string {
	return execFileSync("git", ["-c", "maintenance.auto=false", ...args], {
		cwd,
		encoding: "utf8",
		env: detachedGitEnv(),
	}).trim();
}

const fixtureDirectories: string[] = [];
afterEach(() => {
	for (const path of fixtureDirectories.splice(0))
		rmSync(path, { recursive: true, force: true });
});

const ITEM = "11111111-2222-4333-8444-555555555555";
const RUN = `${ITEM}-1`;
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

function configFixture() {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-retention-test-"));
	fixtureDirectories.push(configDir);
	return configDir;
}

function fixture({ worktree = true } = {}) {
	const configDir = configFixture();
	const dispatcherDir = join(configDir, "dispatchers", "runner-key");
	const runsDir = join(dispatcherDir, "runs");
	const runDir = join(runsDir, RUN);
	const repo = join(runDir, "repo");
	const source = join(configDir, "source");
	const receipt = join(dispatcherDir, `${RUN}.json`);
	const archive = join(dispatcherDir, "archive");
	const writeReceipt = (fields: Record<string, unknown>) =>
		writeFileSync(receipt, JSON.stringify({ repo, ...fields }));
	mkdirSync(runsDir, { recursive: true });
	if (worktree) {
		git(configDir, ["init", "-b", "main", source]);
		git(source, ["config", "user.name", "Tedix Test"]);
		git(source, ["config", "user.email", "test@tedix.dev"]);
		writeFileSync(join(source, ".gitignore"), "node_modules/\ndist/\n");
		writeFileSync(join(source, "README.md"), "fixture\n");
		git(source, ["add", "."]);
		git(source, ["commit", "-m", "fixture"]);
		git(source, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
		git(source, ["worktree", "add", repo, "-b", "lane/test"]);
		writeReceipt({ phase: "settled" });
	}
	return {
		configDir,
		dispatcherDir,
		source,
		runsDir,
		runDir,
		repo,
		receipt,
		archive,
		writeReceipt,
	};
}

function envOf(f: { configDir: string }): NodeJS.ProcessEnv {
	return { TEDIX_CONFIG_DIR: f.configDir };
}

const ampleDisk = () => Number.MAX_SAFE_INTEGER;
const lowDisk = () => 0;
const GIB = 1024 ** 3;

function spare(configDir: string, key: string, id: number, age: number) {
	const path = join(
		dependencySeedsDir(configDir),
		`${key.repeat(32)}.spare-${String(id).padStart(36, "0")}`,
	);
	mkdirSync(path, { recursive: true });
	recordSpareSize(path, GIB);
	const old = new Date(Date.now() - age);
	utimesSync(path, old, old);
	return path;
}

test("previews and enforces the spare limits globally without touching claimed jobs", async () => {
	const configDir = configFixture();
	saveComputerLimits(
		{ workspace: "test", organization: "org_test" },
		{ cleanup: { spareDependenciesGB: 2 * 1.073741824 } },
	);
	const oldest = spare(configDir, "a", 1, 5 * HOUR);
	const excess = spare(configDir, "a", 2, 4 * HOUR);
	const keep = spare(configDir, "a", 3, 3 * HOUR);
	const otherKey = spare(configDir, "b", 4, 2 * HOUR);
	const claimed = `${oldest}.claimed-${process.pid}`;
	mkdirSync(claimed);
	utimesSync(claimed, new Date(1), new Date(1));
	const options = {
		configDir,
		mode: "cache-only" as const,
		freeDiskBytes: ampleDisk,
	};
	expect(
		(await runRetention({ ...options, apply: false })).dependencyCachePruned,
	).toBe(2);
	expect(existsSync(oldest)).toBe(true);

	const lock = tryDependencyCacheLock(configDir)!;
	try {
		expect((await runRetention(options)).dependencyCachePruned).toBe(0);
		expect(existsSync(excess)).toBe(true);
	} finally {
		lock.release();
	}
	const actual = await runRetention(options);
	expect(actual.dependencyCachePruned).toBe(2);
	expect(actual.dependencyCacheBytes).toBe(0); // Allocated bytes are not free-space gains.
	expect([oldest, excess, keep, otherKey, claimed].map(existsSync)).toEqual([
		false,
		false,
		true,
		true,
		true,
	]);
});

test("preflight is bounded and hourly cleanup follows observed free space to the high watermark", async () => {
	const f = fixture({ worktree: false });
	saveComputerLimits(
		{ workspace: "test", organization: "org_test" },
		{
			minFreeDiskGB: 50,
			cleanup: { startBelowGB: 64.42450944, stopAboveGB: 85.89934592 },
		},
	);
	const oldest = spare(f.configDir, "a", 1, 4 * HOUR);
	const second = spare(f.configDir, "b", 2, 3 * HOUR);
	const third = spare(f.configDir, "c", 3, 2 * HOUR);
	const last = spare(f.configDir, "d", 4, HOUR);
	const free = () =>
		(55 +
			(existsSync(oldest) ? 0 : 10) +
			(existsSync(second) ? 0 : 15) +
			(existsSync(third) ? 0 : 5)) *
		GIB;
	const preflight = await preflightRunnerStorage(
		f.dispatcherDir,
		envOf(f),
		free,
	);
	expect(preflight).toMatchObject({
		dependencyCachePruned: 1,
		freeBefore: 55 * GIB,
		freeAfter: 65 * GIB,
	});
	expect(existsSync(second)).toBe(true);
	expect(
		await preflightRunnerStorage(f.dispatcherDir, envOf(f), free),
	).toBeUndefined();
	const continued = await runRetention({
		configDir: f.configDir,
		freeDiskBytes: free,
		mode: "cache-only",
	});
	expect(continued.pressure).toMatchObject({
		target: 80 * GIB,
		freeBefore: 65 * GIB,
		freeAfter: 80 * GIB,
	});
	expect([oldest, second, third, last].map(existsSync)).toEqual([
		false,
		false,
		true,
		true,
	]);
});

test("a time-limited cache preview reports that its estimate is partial", async () => {
	const configDir = configFixture();
	const path = spare(configDir, "a", 1, HOUR);
	const report = await runRetention({
		configDir,
		mode: "cache-only",
		apply: false,
		freeDiskBytes: lowDisk,
		deadline: Date.now() - 1,
	});
	expect(report.deferred).toBeGreaterThan(0);
	expect(report.dependencyCachePruned).toBe(0);
	expect(existsSync(path)).toBe(true);
});

test("capServiceLogs rotates an oversized desktop supervisor log", () => {
	const configDir = configFixture();
	const cap = 1024;
	saveComputerLimits(
		{ workspace: "test", organization: "org_test" },
		{ cleanup: { logMaxMB: cap / (1024 * 1024) } },
	);
	const log = join(configDir, "supervisor.app.log");
	const tail = "x".repeat(cap);
	writeFileSync(log, `older output\n${tail}`);

	capServiceLogs({ TEDIX_CONFIG_DIR: configDir });

	expect(lstatSync(log).size).toBeLessThanOrEqual(cap);
	expect(readFileSync(`${log}.1`, "utf8")).toBe(tail);
});

describe("runRetention evicted refs", () => {
	test("prunes only old evicted refs already reachable from origin/main", async () => {
		const f = fixture();
		writeFileSync(
			join(f.configDir, "supervisor-runners.json"),
			JSON.stringify({ version: 1, runners: [{ repo: f.source }] }),
		);
		const tree = git(f.source, ["rev-parse", "HEAD^{tree}"]);
		const commitAt = (days: number) =>
			execFileSync("git", ["commit-tree", tree, "-m", "snapshot"], {
				cwd: f.source,
				encoding: "utf8",
				env: {
					...detachedGitEnv(),
					GIT_COMMITTER_DATE: `${Math.floor((Date.now() - days * DAY) / 1000)} +0000`,
				},
			}).trim();
		const old = commitAt(100);
		const unique = commitAt(99);
		const young = commitAt(10);
		git(f.source, ["update-ref", "refs/remotes/origin/main", old]);
		git(f.source, ["update-ref", "refs/lane-evicted/old/repo", old]);
		git(f.source, ["update-ref", "refs/lane-evicted/unique/repo", unique]);
		git(f.source, ["update-ref", "refs/lane-evicted/young/repo", young]);
		const refs = () =>
			git(f.source, [
				"for-each-ref",
				"--format=%(refname)",
				"refs/lane-evicted",
			]);

		const dry = await runRetention({ env: envOf(f), apply: false });
		expect(dry.evictedRefsPruned).toBe(1);
		expect(refs()).toBe(
			"refs/lane-evicted/old/repo\nrefs/lane-evicted/unique/repo\nrefs/lane-evicted/young/repo",
		);

		await runRetention({ env: envOf(f) });
		expect(refs()).toBe(
			"refs/lane-evicted/unique/repo\nrefs/lane-evicted/young/repo",
		);
	});
});

describe("runRetention expiry", () => {
	test("reclaims interrupted removals and prunes stale Git metadata before the next checkout", async () => {
		const f = fixture();
		writeFileSync(
			join(f.configDir, "supervisor-runners.json"),
			JSON.stringify({ version: 1, runners: [{ repo: f.source }] }),
		);
		const interrupted = join(f.runDir, "repo.orphan-removed-1");
		mkdirSync(interrupted);
		writeFileSync(join(interrupted, ".git"), "gitdir: /missing/admin\n");
		writeFileSync(join(interrupted, "leftover"), Buffer.alloc(8192, 1));
		const recovery = join(f.runDir, "repo.orphan-123");
		mkdirSync(recovery);
		writeFileSync(join(recovery, "unconfirmed"), "keep this work");
		writeFileSync(join(f.repo, "README.md"), "uncommitted work\n");
		const options = {
			env: envOf(f),
			freeDiskBytes: () => (existsSync(interrupted) ? 0 : 1_000_000),
		};
		const admin = (path: string) => join(f.source, ".git", "worktrees", path);
		const staleRegistration = (name: string, lock?: string) => {
			const path = admin(name);
			mkdirSync(path);
			writeFileSync(
				join(path, "gitdir"),
				join(f.configDir, name, ".git") + "\n",
			);
			writeFileSync(join(path, "HEAD"), "ref: refs/heads/main\n");
			writeFileSync(join(path, "commondir"), "../..\n");
			if (lock) writeFileSync(join(path, "locked"), lock + "\n");
		};
		mkdirSync(join(f.configDir, "broken"));
		staleRegistration("broken");
		staleRegistration("dispatcher-locked", LANE_WORKTREE_LOCK_REASON);
		staleRegistration("foreign-locked", "external owner");
		const preview = await runRetention({ ...options, apply: false });
		expect(preview.errors).toEqual([]);
		expect(preview.compactedDirs).toBe(1);
		expect(preview.compactedBytes).toBeGreaterThan(0);
		expect(existsSync(interrupted)).toBe(true);
		expect(existsSync(admin("broken"))).toBe(true);

		const applied = await runRetention(options);
		expect(applied.errors).toEqual([]);
		expect(applied.compactedDirs).toBe(1);
		expect(applied.compactedBytes).toBe(1_000_000);
		expect(existsSync(interrupted)).toBe(false);
		expect(readFileSync(join(recovery, "unconfirmed"), "utf8")).toBe(
			"keep this work",
		);
		expect(readFileSync(join(f.repo, "README.md"), "utf8")).toBe(
			"uncommitted work\n",
		);
		expect(existsSync(admin("broken"))).toBe(false);
		expect(existsSync(admin("dispatcher-locked"))).toBe(false);
		expect(existsSync(admin("foreign-locked"))).toBe(true);
		expect((await runRetention(options)).compactedDirs).toBe(0);

		const destination = join(f.configDir, "dispatcher-locked");
		git(f.source, ["worktree", "add", "--detach", destination, "origin/main"]);
		expect(readFileSync(join(destination, "README.md"), "utf8")).toBe(
			"fixture\n",
		);
	});

	test("keeps a checkout claimed by a retry before it replaces the settled receipt", async () => {
		const f = fixture();
		const lock = tryRunFolderLock(f.dispatcherDir, ITEM)!;
		const interrupted = join(f.runDir, "repo.orphan-removed-1");
		mkdirSync(interrupted);
		// A run folder without a receipt is held as well, and named.
		mkdirSync(join(f.runsDir, `${ITEM}-9`, "task"), { recursive: true });
		try {
			const report = await runRetention({
				env: envOf(f),
				freeDiskBytes: lowDisk,
			});
			expect(existsSync(interrupted)).toBe(true);
			// The supervisor logs what keeps the disk short instead of only
			// "expired 0" again.
			expect(
				report.pressure?.held?.map(({ name, reason, detail }) => ({
					name,
					reason,
					detail,
				})),
			).toEqual(
				expect.arrayContaining([
					{
						name: RUN,
						reason: "protected",
						detail: "another process holds its run lock",
					},
					{ name: `${ITEM}-9`, reason: "unsettled", detail: "no receipt" },
				]),
			);
			expect(existsSync(join(f.repo, ".git"))).toBe(true);
		} finally {
			lock.release();
		}
	});

	test("releases only clean dispatcher-owned siblings of an unstarted retry", async () => {
		const f = fixture();
		const siblings = ["repo-2", "repo-3", "repo-4", "repo-5"].map((name) =>
			join(f.runDir, name),
		);
		for (const path of siblings) {
			git(f.source, ["worktree", "add", "--detach", path, "main"]);
			if (path !== siblings[3])
				git(f.source, [
					"worktree",
					"lock",
					"--reason",
					LANE_WORKTREE_LOCK_REASON,
					path,
				]);
		}
		writeFileSync(join(siblings[1]!, "draft"), "unique");
		git(siblings[2]!, ["commit", "--allow-empty", "-m", "local"]);
		f.writeReceipt({
			phase: "deferred",
			admissionState: "not_sent",
			sourceRepo: f.source,
		});
		const options = {
			env: envOf(f),
			now: Date.now() + 2 * HOUR,
			freeDiskBytes: ampleDisk,
		};
		await runRetention({ ...options, apply: false });
		expect(siblings.every((path) => existsSync(path))).toBe(true);
		await runRetention(options);
		expect(siblings.map(existsSync)).toEqual([false, true, true, true]);
		expect(existsSync(f.repo)).toBe(true);
		expect(existsSync(f.receipt)).toBe(true);
	});

	test("compacts deferred checkouts under pressure without expiring the run or losing work", async () => {
		const f = fixture();
		const superseded = join(f.runDir, "repo-2");
		const dirty = join(f.runDir, "repo-3");
		for (const repo of [superseded, dirty])
			git(f.source, ["worktree", "add", "--detach", repo, "main"]);
		writeFileSync(join(superseded, "change.txt"), "unpushed\n");
		git(superseded, ["add", "change.txt"]);
		git(superseded, ["commit", "-m", "unpushed"]);
		const commit = git(superseded, ["rev-parse", "HEAD"]);
		writeFileSync(join(dirty, "README.md"), "uncommitted\n");
		const deps = join(f.repo, "node_modules");
		const dist = join(superseded, "dist");
		const dirtyDeps = join(dirty, "node_modules");
		// The dirty checkout's lockfile can reinstall its dependencies.
		writeFileSync(join(dirty, "package.json"), "{}");
		writeFileSync(join(dirty, "bun.lock"), "lock");
		const dirtyDist = join(dirty, "dist");
		for (const generated of [deps, dist, dirtyDeps, dirtyDist]) {
			mkdirSync(generated);
			writeFileSync(join(generated, "output"), "generated\n");
		}
		f.writeReceipt({ phase: "deferred" });
		const receipt = readFileSync(f.receipt, "utf8");
		const freeDiskBytes = () =>
			92_000_000_000 +
			(existsSync(deps) ? 0 : 12_000_000_000) +
			(existsSync(dist) ? 0 : 12_000_000_000);
		const options = { env: envOf(f), freeDiskBytes };

		await runRetention({
			env: envOf(f),
			now: Date.now() + 20 * DAY,
			freeDiskBytes: ampleDisk,
		});
		expect(existsSync(deps)).toBe(true);
		const preview = await runRetention({ ...options, apply: false });
		expect(preview.compactedDirs).toBe(3);
		expect([deps, dist].map(existsSync)).toEqual([true, true]);
		const report = await runRetention(options);
		expect(report).toMatchObject({
			compactedDirs: 3,
			expiredRuns: 0,
			freeBefore: 92_000_000_000,
			freeAfter: 116_000_000_000,
			errors: [],
		});
		expect([deps, dist, dirtyDeps, dirtyDist].map(existsSync)).toEqual([
			false,
			false,
			false,
			true,
		]);
		expect(git(superseded, ["rev-parse", "HEAD"])).toBe(commit);
		expect(readFileSync(join(dirty, "README.md"), "utf8")).toBe(
			"uncommitted\n",
		);
		expect(readFileSync(f.receipt, "utf8")).toBe(receipt);
	});

	test("charges the compaction budget once per deferred checkout", async () => {
		const f = fixture();
		f.writeReceipt({ phase: "deferred" });
		saveComputerLimits(
			{ workspace: "test", organization: "org_test" },
			{ cleanup: { maxItemsPerPass: 3 } },
		);
		const checkouts = [
			f.repo,
			...[2, 3, 4].map((n) => join(f.runDir, `repo-${n}`)),
		];
		for (const repo of checkouts.slice(1))
			git(f.source, ["worktree", "add", "--detach", repo, "main"]);
		const generated = [
			"node_modules",
			"apps/web/node_modules",
			"packages/ui/dist",
		];
		for (const repo of checkouts)
			for (const dir of generated)
				mkdirSync(join(repo, dir), { recursive: true });

		const report = await runRetention({
			env: envOf(f),
			freeDiskBytes: lowDisk,
		});
		expect(report).toMatchObject({
			compactedDirs: 9,
			expiredRuns: 0,
			errors: [],
		});
		const remaining = checkouts.map(
			(repo) => generated.filter((dir) => existsSync(join(repo, dir))).length,
		);
		expect(remaining.sort()).toEqual([0, 0, 0, 3]);
	});

	test("keeps generated files in a deferred checkout while a retry holds its lock", async () => {
		const f = fixture();
		f.writeReceipt({ phase: "deferred" });
		const deps = join(f.repo, "node_modules");
		mkdirSync(deps);
		const lock = tryRunFolderLock(f.dispatcherDir, ITEM)!;
		try {
			const report = await runRetention({
				env: envOf(f),
				freeDiskBytes: lowDisk,
			});
			expect(report.compactedDirs).toBe(0);
			expect(existsSync(deps)).toBe(true);
		} finally {
			lock.release();
		}
	});

	test("defers restore-point pruning and checkout expiry while a writer holds the lock", async () => {
		const f = fixture();
		git(f.repo, ["commit", "--allow-empty", "-m", "Unpushed work"]);
		const idleSince = new Date(Date.now() - 2 * HOUR);
		utimesSync(f.repo, idleSince, idleSince);
		const points = join(f.configDir, "restore-points");
		const staging = join(f.configDir, "restore-points-staging");
		mkdirSync(points);
		mkdirSync(staging);
		const options = { env: envOf(f), freeDiskBytes: lowDisk };
		const lockDir = join(f.configDir, "restore-points-lock");
		const lock = beginFileLock(lockDir);
		try {
			const report = await runRetention(options);
			expect(report).toMatchObject({
				deferred: 2,
				errors: [],
				expiredRuns: 0,
			});
			expect(report.pressure?.held).toContainEqual(
				expect.objectContaining({ name: RUN, reason: "deferred" }),
			);
			expect(readdirSync(lockDir)).toHaveLength(1);
			expect(existsSync(staging)).toBe(true);
			expect(existsSync(f.repo)).toBe(true);
		} finally {
			lock.release();
		}

		expect(await runRetention(options)).toMatchObject({
			deferred: 0,
			errors: [],
			expiredRuns: 1,
			restorePoints: 1,
		});
		expect(existsSync(join(points, `${RUN}-repo.bundle`))).toBe(true);
		expect(existsSync(f.runDir)).toBe(false);
	});

	test("does not report or count a run that vanishes before the archive rename", async () => {
		const f = fixture({ worktree: false });
		mkdirSync(f.runDir);
		f.writeReceipt({ phase: "settled" });
		let expiring = false;
		const report = await runRetention({
			env: envOf(f),
			progress: (step) => {
				if (step === `expiring ${RUN} under disk pressure`) expiring = true;
			},
			freeDiskBytes: () => {
				// The expiry takes a free-space reading before renaming the run.
				if (expiring) rmSync(f.runDir, { recursive: true, force: true });
				expiring = false;
				return 0;
			},
		});
		expect(report).toMatchObject({
			errors: [],
			expiredRuns: 0,
			expiredBytes: 0,
			pressure: { expiredRuns: 0, held: [] },
		});
		expect(existsSync(f.runDir)).toBe(false);
		expect(readdirSync(f.archive)).toEqual([]);
	});

	test("keeps retry files in normal, interrupted-expiry and archived folders", async () => {
		const f = fixture();
		const now = Date.now();
		f.writeReceipt({
			phase: "settled",
			outcome: "failed",
			retentionSettledAt: now,
		});
		const expired = `${f.runDir}.expired-${now - DAY}`;
		const archived = join(f.archive, `${RUN}-${now - 4 * DAY}`);
		mkdirSync(expired);
		mkdirSync(archived, { recursive: true });

		await runRetention({
			env: envOf(f),
			now: now + 4 * DAY,
			freeDiskBytes: ampleDisk,
		});
		expect(existsSync(join(f.repo, ".git"))).toBe(true);
		expect(existsSync(expired)).toBe(true);
		expect(existsSync(archived)).toBe(true);
	});

	test("disk pressure evicts a retry checkout after saving its commits for the retry", async () => {
		const f = fixture();
		const { runDir, repo } = f;
		writeFileSync(join(repo, "change.txt"), "unpushed\n");
		git(repo, ["add", "change.txt"]);
		git(repo, ["commit", "-m", "unpushed"]);
		const commit = git(repo, ["rev-parse", "HEAD"]);
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		f.writeReceipt({
			phase: "deferred",
			outcome: "failed",
			retentionSettledAt: Date.now(),
		});
		await runRetention({ env: envOf(f), freeDiskBytes: lowDisk });
		expect(existsSync(runDir)).toBe(false);
		expect(git(f.source, ["rev-parse", `refs/lane-evicted/${RUN}/repo`])).toBe(
			commit,
		);
	});

	test("disk pressure keeps a dirty retry checkout but reclaims its reinstallable dependencies", async () => {
		const f = fixture();
		writeFileSync(join(f.repo, "package.json"), "{}");
		writeFileSync(join(f.repo, "bun.lock"), "lock");
		const deps = join(f.repo, "node_modules");
		mkdirSync(deps);
		f.writeReceipt({
			phase: "deferred",
			outcome: "failed",
			retentionSettledAt: Date.now(),
		});
		const report = await runRetention({
			env: envOf(f),
			freeDiskBytes: lowDisk,
		});
		expect(report).toMatchObject({ expiredRuns: 0, errors: [] });
		expect(existsSync(deps)).toBe(false);
		expect(existsSync(join(f.repo, "bun.lock"))).toBe(true);
	});

	test("removes only the quiet temp folders of runner sessions whose run folder is gone", async () => {
		const f = fixture({ worktree: false });
		mkdirSync(f.runDir);
		const tmp = join(f.configDir, "tmp");
		const root = join(tmp, `claude-${process.getuid?.()}`);
		const session = (path: string) => {
			const folder = join(root, path.replace(/[^a-zA-Z0-9]/g, "-"));
			mkdirSync(join(folder, "scratchpad"), { recursive: true });
			return folder;
		};
		const runs = join(realpathSync(f.configDir), "dispatchers/runner-key/runs");
		const gone = session(join(runs, `${ITEM}-2`, "repo"));
		const present = session(join(runs, RUN, "repo"));
		const other = session(`/Users/someone/project/runs/${ITEM}-2/repo`);
		const cloned = session(join(runs, `${ITEM}-3`, "repo"));
		mkdirSync(join(cloned, "scratchpad", "clone", ".git"), { recursive: true });
		const env = { ...envOf(f), CLAUDE_CODE_TMPDIR: tmp };
		const options = { env, freeDiskBytes: ampleDisk };

		expect((await runRetention(options)).sessionTempFolders).toBe(0);
		const report = await runRetention({
			...options,
			now: Date.now() + 2 * HOUR,
		});
		expect(report).toMatchObject({ sessionTempFolders: 1, errors: [] });
		expect([gone, present, other, cloned].map(existsSync)).toEqual([
			false,
			true,
			true,
			true,
		]);
	});

	test("reports failed archive removals, preserves unknown restore files and rotates logs", async () => {
		const f = fixture({ worktree: false });
		const { archive } = f;
		const badArchive = "66666666-7777-4888-8999-000000000000-1-1";
		const points = join(f.configDir, "restore-points");
		const badPoint = "a-failed-restore-point";
		const goodPoint = "z-old-restore-point";
		mkdirSync(join(archive, badArchive), { recursive: true });
		mkdirSync(points);
		for (const name of [badPoint, goodPoint]) {
			const point = join(points, name);
			writeFileSync(point, "restore point");
			const old = new Date(Date.now() - 100 * DAY);
			utimesSync(point, old, old);
		}
		const log = join(f.configDir, "supervisor.app.log");
		writeFileSync(log, "x".repeat(2048));
		saveComputerLimits(
			{ workspace: "test", organization: "org_test" },
			{ cleanup: { logMaxMB: 1 / 1024 } },
		);

		const rm = fsPromises.rm;
		const remove = spyOn(fsPromises, "rm").mockImplementation(
			async (path, options) => {
				if (
					path === join(archive, badArchive) ||
					path === join(points, badPoint)
				)
					throw new Error("permission denied");
				return rm(path, options);
			},
		);
		try {
			const report = await runRetention({ env: envOf(f) });

			expect(report.errors).toEqual([`${badArchive}: permission denied`]);
			expect(existsSync(`${log}.1`)).toBe(true);
			expect(existsSync(join(points, goodPoint))).toBe(true);
		} finally {
			remove.mockRestore();
		}
	});

	test("an archive named by a bare UUID uses its mtime, receipt and lock", async () => {
		const f = fixture({ worktree: false });
		const archived = join(f.archive, ITEM);
		// The last UUID segment is numeric, just like an archive timestamp.
		mkdirSync(archived, { recursive: true });
		const now = Date.now();
		await runRetention({ env: envOf(f), now });
		expect(existsSync(archived)).toBe(true);

		const settle = (outcome: string) =>
			f.writeReceipt({
				phase: "settled",
				outcome,
				retentionSettledAt: now,
				repo: join(f.runsDir, ITEM, "repo"),
			});
		const sweep = () => runRetention({ env: envOf(f), now: now + 8 * DAY });
		settle("failed");
		await sweep();
		expect(existsSync(archived)).toBe(true);

		settle("succeeded");
		const lock = tryRunFolderLock(f.dispatcherDir, ITEM)!;
		try {
			await sweep();
			expect(existsSync(archived)).toBe(true);
		} finally {
			lock.release();
		}
		await sweep();
		expect(existsSync(archived)).toBe(false);
	});

	test("supervisor archive cap keeps a run whose receipt retains it for retry", async () => {
		const f = fixture({ worktree: false });
		const { archive } = f;
		const archived = join(archive, `${RUN}-1`);
		mkdirSync(archived, { recursive: true });
		f.writeReceipt({
			phase: "settled",
			outcome: "failed",
			retentionSettledAt: Date.now(),
		});
		// Archives whose receipt was already pruned still count toward the cap.
		for (let index = 0; index < 102; index++)
			mkdirSync(
				join(archive, `66666666-7777-4888-8999-000000000000-1-${index + 2}`),
			);
		const maintenance = new RunMaintenance(
			f.dispatcherDir,
			{ repo: f.source },
			{
				cleanup: async () => true,
				directoryBytes: async () => 0,
				freeDiskBytes: lowDisk,
				t3Threads: {} as never,
			},
			() => {},
			{
				running: new Map(),
				preparing: new Set(),
				stopping: () => false,
				scanReceipts: () => ({ receipts: [], blockers: new Map() }),
				forgetReceipt: () => {},
			},
		);
		maintenance.afterPickup([], new Map());
		await Promise.all(maintenance.pending());
		expect(existsSync(archived)).toBe(true);
		expect(readdirSync(archive)).toHaveLength(101);
	});

	test("saves superseded checkouts before settlement while keeping the current and in-use checkouts", async () => {
		const f = fixture();
		const dirty = join(f.runDir, "repo-2");
		const deleted = join(f.runDir, "repo-3");
		const busy = join(f.runDir, "repo-4");
		const current = join(f.runDir, "repo-5");
		for (const repo of [dirty, deleted, busy, current])
			git(f.source, ["worktree", "add", "--detach", repo, "main"]);
		git(dirty, ["commit", "--allow-empty", "-m", "Unpushed work"]);
		const head = git(dirty, ["rev-parse", "HEAD"]);
		writeFileSync(join(dirty, "README.md"), "edited work\n");
		writeFileSync(join(dirty, "draft"), "new work\n");
		rmSync(join(deleted, "README.md"));
		f.writeReceipt({
			itemId: ITEM,
			version: 1,
			phase: "settling",
			repo: current,
			pendingCommitProof: "pending",
		});
		const receipt = readFileSync(f.receipt, "utf8");
		const scanReceipts = () => ({
			receipts: readLaneReceipts(f.dispatcherDir).receipts,
			blockers: new Map(),
		});
		const maintenance = new RunMaintenance(
			f.dispatcherDir,
			{ repo: f.source, checkoutCapBytes: 1024 },
			{
				cleanup: (source, repo, evict, refused) =>
					cleanupLaneWorktree(source, repo, undefined, evict, refused, () =>
						createRestorePoint(repo, RUN, f.configDir),
					),
				directoryBytes: async () => 512,
				freeDiskBytes: ampleDisk,
				t3Threads: {} as never,
			},
			() => {},
			{
				running: new Map(),
				preparing: new Set(),
				stopping: () => false,
				scanReceipts,
				forgetReceipt: () => {},
			},
		);
		const child = Bun.spawn(["sleep", "30"], { cwd: busy });
		try {
			maintenance.afterPickup(scanReceipts().receipts, new Map());
			await Promise.all(maintenance.pending());
			expect(child.exitCode).toBeNull();
		} finally {
			child.kill();
			await child.exited;
		}
		expect(readdirSync(f.runDir).sort()).toEqual(["repo-4", "repo-5"]);
		expect(readFileSync(f.receipt, "utf8")).toBe(receipt);
		const saved = `refs/lane-evicted/${RUN}/repo-2`;
		expect(git(f.source, ["rev-parse", `${saved}^`])).toBe(head);
		expect(git(f.source, ["show", `${saved}:README.md`])).toBe("edited work");
		expect(git(f.source, ["show", `${saved}:draft`])).toBe("new work");
		expect(
			git(f.source, [
				"ls-tree",
				`refs/lane-evicted/${RUN}/repo-3`,
				"README.md",
			]),
		).toBe("");
	});

	test.each([
		{ name: "no receipt", age: 2 * HOUR, row: undefined, released: true },
		{
			name: "unconfirmed settlement",
			age: 2 * HOUR,
			row: { phase: "settling", attemptId: "attempt", outcome: "failed" },
			released: true,
		},
		{
			name: "recent checkout",
			age: 0,
			row: { phase: "settling", outcome: "failed" },
			released: false,
		},
		{
			name: "pending commit proof",
			age: 2 * HOUR,
			row: {
				phase: "settling",
				outcome: "failed",
				pendingCommitProof: "proof",
			},
			released: false,
		},
		{
			name: "running receipt",
			age: 2 * HOUR,
			row: { phase: "running", attemptId: "attempt" },
			released: false,
		},
	])(
		"dispatcher timeout handles $name below the checkout cap",
		async ({ age, row, released }) => {
			const f = fixture();
			const { runDir, repo, receipt } = f;
			const savedReceipt = row
				? JSON.stringify({ ...row, itemId: ITEM, version: 1, repo })
				: undefined;
			if (savedReceipt) writeFileSync(receipt, savedReceipt);
			else rmSync(receipt);
			writeFileSync(join(runDir, "result.log"), "run result");
			mkdirSync(join(runDir, "evidence"));
			writeFileSync(join(runDir, "evidence", "proof.json"), "{}");
			writeFileSync(join(repo, "README.md"), "uncommitted work\n");
			const then = new Date(Date.now() - age);
			utimesSync(repo, then, then);
			const interruptedRemoval = join(runDir, "repo.orphan-removed-1");
			mkdirSync(interruptedRemoval);
			utimesSync(interruptedRemoval, then, then);
			const scanReceipts = () => ({
				receipts: readLaneReceipts(f.dispatcherDir).receipts,
				blockers: new Map(),
			});
			const maintenance = new RunMaintenance(
				f.dispatcherDir,
				{ repo: f.source, checkoutCapBytes: 1024 },
				{
					cleanup: (source, destination, evict, refused) =>
						cleanupLaneWorktree(
							source,
							destination,
							() => false,
							evict,
							refused,
						),
					directoryBytes: async () => 512,
					freeDiskBytes: lowDisk,
					t3Threads: {} as never,
				},
				() => {},
				{
					running: new Map(),
					preparing: new Set(),
					stopping: () => false,
					scanReceipts,
					forgetReceipt: () => {},
				},
			);
			maintenance.afterPickup(scanReceipts().receipts, new Map());
			await Promise.all(maintenance.pending());
			expect(existsSync(repo)).toBe(!released);
			expect(existsSync(interruptedRemoval)).toBe(!released);
			if (released) {
				expect(readFileSync(join(runDir, "result.log"), "utf8")).toBe(
					"run result",
				);
				expect(
					readFileSync(join(runDir, "evidence", "proof.json"), "utf8"),
				).toBe("{}");
				expect(
					existsSync(receipt) ? readFileSync(receipt, "utf8") : undefined,
				).toBe(savedReceipt);
				expect(
					git(f.source, ["show", `refs/lane-evicted/${RUN}/repo:README.md`]),
				).toBe("uncommitted work");
			}
		},
	);

	test("rechecks settlement after the child exits and before deleting a reused checkout", async () => {
		const f = fixture();
		const { repo } = f;
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 15 * DAY,
			inUseCheckout: () => {
				writeFileSync(
					join(f.dispatcherDir, `${ITEM}-2.json`),
					JSON.stringify({ phase: "settling", repo }),
				);
				return false;
			},
		});
		expect(report.protectedRuns.join()).toContain(
			"run settlement is not confirmed",
		);
		expect(existsSync(join(repo, ".git"))).toBe(true);
	});

	test("keeps a checkout if the required Git bundle cannot be written", async () => {
		const f = fixture();
		const { repo } = f;
		git(repo, ["commit", "--allow-empty", "-m", "Unpushed work"]);
		const head = git(repo, ["rev-parse", "HEAD"]);
		const points = join(f.configDir, "restore-points");
		writeFileSync(points, "restore store unavailable");
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 15 * DAY,
			freeDiskBytes: ampleDisk,
			inUseCheckout: async () => false,
		});
		expect(report.errors.join("\n")).toContain("EEXIST");
		const removed = await cleanupLaneWorktree(
			f.source,
			repo,
			() => false,
			"terminal",
			undefined,
			() => createRestorePoint(repo, RUN, f.configDir),
		);
		expect(removed).toBe(false);
		expect(git(repo, ["rev-parse", "HEAD"])).toBe(head);
		expect(existsSync(join(points, `${RUN}-repo.json`))).toBe(false);
	});

	test("reuses the bundle on concurrent retries and replaces it when HEAD changes", async () => {
		const { configDir, repo, source } = fixture();
		const points = join(configDir, "restore-points");
		const write = () => createRestorePoint(repo, RUN, configDir);
		git(repo, ["commit", "--allow-empty", "-m", "First checkpoint"]);
		const [first, retry] = await Promise.all([write(), write()]);
		expect(retry).toBe(first);
		const original = join(points, `${RUN}-repo.bundle`);
		const inode = lstatSync(original).ino;
		writeFileSync(join(repo, "scratch"), "untracked");
		await write();
		const reused = readdirSync(points).filter((name) =>
			name.endsWith(".bundle"),
		);
		expect(reused).toHaveLength(1);
		expect(lstatSync(join(points, reused[0]!)).ino).toBe(inode);
		git(repo, ["add", "scratch"]);
		git(repo, ["commit", "-m", "Second checkpoint"]);
		await write();
		const [point] = await restoreStoreEntries(points);
		expect(await restoreStoreEntries(points)).toHaveLength(1);
		expect(git(repo, ["bundle", "list-heads", point!.bundle!, "HEAD"])).toBe(
			`${git(repo, ["rev-parse", "HEAD"])} HEAD`,
		);

		git(repo, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
		const options = { configDir, mode: "cache-only" as const };
		expect(git(source, ["rev-parse", "origin/main"])).toBe(
			git(repo, ["rev-parse", "HEAD"]),
		);
		expect(
			(await runRetention({ ...options, apply: false })).restorePointsPruned,
		).toBe(1);
		expect(existsSync(point!.bundle!)).toBe(true);
		expect((await runRetention(options)).restorePointsPruned).toBe(1);
		expect(readdirSync(points)).toEqual([]);
	});

	test("keeps unlanded checkpoints without settlement proof, then prunes settled Work", async () => {
		const { configDir, repo } = fixture();
		git(repo, ["commit", "--allow-empty", "-m", "Unlanded checkpoint"]);
		const point = (await createRestorePoint(repo, RUN, configDir))!;
		const options = { configDir, mode: "cache-only" as const };
		const unavailable = async () => {
			throw new Error("Work unavailable");
		};
		expect(
			(
				await runRetention({
					...options,
					readers: { restoreWork: unavailable },
				})
			).restorePointsPruned,
		).toBe(0);
		expect(existsSync(point)).toBe(true);
		const settled = async (id: string) => id === ITEM;
		expect(
			(await runRetention({ ...options, readers: { restoreWork: settled } }))
				.restorePointsPruned,
		).toBe(1);
		expect(existsSync(point)).toBe(false);
	});

	test("the restore cap evicts whole points oldest first, including mixed-case orphan folders", async () => {
		const configDir = configFixture();
		const points = join(configDir, "restore-points");
		const old = join(points, `${RUN}-repo.orphan-sjA4ik`);
		mkdirSync(old, { recursive: true });
		writeFileSync(join(old, "notes"), Buffer.alloc(64 * 1024, 1));
		utimesSync(old, new Date(0), new Date(0));
		const newer = join(points, `${RUN}-repo.bundle`);
		writeFileSync(newer, "newer bundle");
		writeFileSync(`${newer.slice(0, -".bundle".length)}.json`, "{}");
		const entries = await restoreStoreEntries(points);
		await trimRestoreStore(entries, entries[1]!.bytes, removeRestorePoint);
		expect(existsSync(old)).toBe(false);
		expect(readdirSync(points)).toHaveLength(2);
	});

	test("keeps a dirty worktree and copies a nested checkout without reproducible dependencies", async () => {
		const f = fixture();
		const { runDir, repo } = f;
		const nestedPath = join(".ops-work", "build");
		const nested = join(repo, nestedPath);
		mkdirSync(join(repo, ".ops-work"));
		git(repo, ["clone", f.source, nested]);
		mkdirSync(join(nested, "dist"));
		writeFileSync(join(nested, "dist", "work.txt"), "unpushed");
		git(nested, ["add", "-f", "dist/work.txt"]);
		git(nested, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-m",
			"Nested work",
		]);
		const head = git(nested, ["rev-parse", "HEAD"]);
		writeFileSync(join(nested, "dist", "work.txt"), "staged");
		git(nested, ["add", "-u"]);
		writeFileSync(join(nested, "dist", "work.txt"), "unstaged");
		writeFileSync(join(nested, "notes.txt"), "untracked");
		writeFileSync(join(nested, "package.json"), "{}");
		writeFileSync(join(nested, "bun.lock"), "lock");
		mkdirSync(join(nested, "node_modules"));
		writeFileSync(join(nested, "node_modules", "dependency"), "generated");
		mkdirSync(join(repo, "build"));
		writeFileSync(join(repo, "build", "unique.txt"), "not ignored");

		f.writeReceipt({
			phase: "settled",
			retentionSettledAt: Date.now() - 15 * DAY,
		});
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		const config = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = f.configDir;
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const exit = await runStorageCommand(["clean", "--json"]);
			expect(exit).toBe(0);
		} finally {
			log.mockRestore();
			if (config === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = config;
		}
		expect(existsSync(runDir)).toBe(true);
		await createRestorePoint(repo, RUN, f.configDir);
		const restored = join(
			f.configDir,
			"restore-points",
			`${RUN}-repo-files`,
			nestedPath,
		);
		expect(git(restored, ["rev-parse", "HEAD"])).toBe(head);
		expect(git(restored, ["show", ":dist/work.txt"])).toBe("staged");
		expect(readFileSync(join(restored, "dist", "work.txt"), "utf8")).toBe(
			"unstaged",
		);
		expect(readFileSync(join(restored, "notes.txt"), "utf8")).toBe("untracked");
		expect(existsSync(join(restored, "node_modules"))).toBe(false);
		expect(
			readFileSync(join(restored, "..", "..", "build", "unique.txt"), "utf8"),
		).toBe("not ignored");
	});

	test("a settled run expires after 14 days and keeps unique restore points past the window", async () => {
		const f = fixture();
		const { runDir, repo } = f;
		writeFileSync(join(repo, "unpushed.txt"), "keep me");
		git(repo, ["add", "unpushed.txt"]);
		git(repo, ["commit", "-m", "unpushed work"]);
		mkdirSync(join(runDir, "task"));
		writeFileSync(join(runDir, "task", "notes.txt"), "task data");
		// cleanupLaneWorktree only evicts a checkout idle for an hour.
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		await runRetention({
			env: envOf(f),
			now: Date.now() + 15 * DAY,
			freeDiskBytes: ampleDisk,
			// The sandboxed test host cannot spawn `ps`; the kernel cwd probe
			// in pathInUse still guards the run folder itself.
			inUseCheckout: async () => false,
		});
		expect(existsSync(runDir)).toBe(false);
		const points = join(f.configDir, "restore-points");
		const restored = join(f.configDir, "restored");
		git(f.configDir, ["clone", join(points, `${RUN}-repo.bundle`), restored]);
		expect(readFileSync(join(restored, "unpushed.txt"), "utf8")).toBe(
			"keep me",
		);
		const task = readdirSync(points).find((name) => name.endsWith("-task"))!;
		expect(readFileSync(join(points, task, "notes.txt"), "utf8")).toBe(
			"task data",
		);
		await runRetention({ env: envOf(f), now: Date.now() + 95 * DAY });
		expect(readdirSync(points)).toHaveLength(3);
	});
});

describe("runRetention stale live receipts", () => {
	/** Back-dates a path and everything under it except dependency folders. */
	function age(path: string, by: number) {
		const when = new Date(Date.now() - by);
		const walk = (target: string) => {
			utimesSync(target, when, when);
			if (!lstatSync(target).isDirectory() || target.endsWith("node_modules"))
				return;
			for (const name of readdirSync(target)) walk(join(target, name));
		};
		walk(path);
	}
	function quietRun(receipt: Record<string, unknown>, by: number) {
		const f = fixture();
		const deps = join(f.repo, "node_modules");
		mkdirSync(deps);
		writeFileSync(join(deps, "x"), "x");
		f.writeReceipt(receipt);
		age(f.runDir, by);
		const then = new Date(Date.now() - by);
		utimesSync(f.receipt, then, then);
		return { ...f, deps };
	}

	const SESSION = "t3:thread";
	const ATTEMPT = "11111111-2222-4333-8444-666666666666";
	const missingThread = { threads: async () => [] };

	test("compacts a checkout after both the host thread and recent activity are gone", async () => {
		const f = quietRun({ phase: "running", session: SESSION }, 3 * DAY);
		const readme = join(f.repo, "README.md");
		const now = new Date();
		const old = new Date(now.getTime() - 3 * DAY);
		utimesSync(readme, now, now);
		const sweep = () =>
			runRetention({
				env: envOf(f),
				readers: missingThread,
				freeDiskBytes: ampleDisk,
			});
		await sweep();
		expect(existsSync(join(f.deps, "x"))).toBe(true);
		utimesSync(readme, old, old);
		await sweep();
		expect(existsSync(join(f.deps, "x"))).toBe(false);
	});

	test("an ended Attempt frees a live-phase receipt even if the host is unreachable", async () => {
		const f = quietRun(
			{ phase: "running", session: SESSION, attemptId: ATTEMPT },
			3 * HOUR,
		);
		await runRetention({
			env: envOf(f),
			freeDiskBytes: ampleDisk,
			readers: {
				threads: async () => {
					throw new Error("host unavailable");
				},
				attempt: async () => ({
					id: ATTEMPT,
					runtimeState: "expired",
					outcome: null,
					finishedAt: null,
					expiresAt: new Date(Date.now() - 2 * HOUR).toISOString(),
				}),
			},
		});
		expect(existsSync(join(f.deps, "x"))).toBe(false);
	});

	test("disk pressure expires a stale live run and a deferred failed run without a settle time", async () => {
		for (const receipt of [
			{ phase: "running", session: SESSION },
			{ phase: "deferred", outcome: "failed" },
		]) {
			const f = quietRun(receipt, 2 * DAY);
			await runRetention({
				env: envOf(f),
				freeDiskBytes: lowDisk,
				readers: missingThread,
			});
			expect(existsSync(f.runDir)).toBe(false);
		}
	});

	test.each(["running", "deferred"])(
		"disk pressure keeps an old pid-less %s receipt when its host thread is busy",
		async (phase) => {
			const f = quietRun(
				{ phase, session: SESSION, attemptId: ATTEMPT },
				2 * DAY,
			);
			const report = await runRetention({
				env: envOf(f),
				freeDiskBytes: lowDisk,
				readers: {
					threads: async (view) =>
						view ? [] : [{ id: "thread", busy: true, worktreePath: f.repo }],
					attempt: async () => ({
						id: ATTEMPT,
						runtimeState: "expired",
						outcome: null,
						finishedAt: null,
						expiresAt: null,
					}),
				},
			});
			expect(report.pressure?.held?.[0]).toMatchObject({
				name: RUN,
				reason: "live",
			});
			expect(existsSync(join(f.deps, "x"))).toBe(true);
		},
	);

	test("a missing host thread cannot override a live Attempt lease", async () => {
		const f = quietRun(
			{ phase: "running", session: SESSION, attemptId: ATTEMPT },
			20 * DAY,
		);
		await runRetention({
			env: envOf(f),
			freeDiskBytes: lowDisk,
			readers: {
				...missingThread,
				attempt: async () => ({
					id: ATTEMPT,
					runtimeState: "running",
					outcome: null,
					finishedAt: null,
					expiresAt: new Date(Date.now() + HOUR).toISOString(),
				}),
			},
		});
		expect(existsSync(join(f.deps, "x"))).toBe(true);
	});

	test("an archived thread alone does not prove that its Attempt ended", async () => {
		const f = quietRun({ phase: "running", session: SESSION }, 10 * DAY);
		await runRetention({
			env: envOf(f),
			freeDiskBytes: lowDisk,
			readers: {
				threads: async (view) =>
					view === "archived"
						? [{ id: "thread", busy: false, worktreePath: f.repo }]
						: [],
			},
		});
		expect(existsSync(join(f.deps, "x"))).toBe(true);
	});

	test("a live process keeps a settled run even past its retention window", async () => {
		const f = fixture();
		const { runDir, repo } = f;
		age(runDir, 2 * DAY);
		const held = (settledAt: number) =>
			f.writeReceipt({
				phase: "settled",
				retentionSettledAt: settledAt,
				session: SESSION,
			});
		const sweep = () =>
			runRetention({
				env: envOf(f),
				freeDiskBytes: lowDisk,
				readers: missingThread,
			});
		const thread = spawn("sleep", ["60"], { cwd: repo });
		try {
			held(Date.now() - HOUR);
			await sweep();
			expect(existsSync(runDir)).toBe(true);
			held(Date.now() - 2 * DAY);
			await sweep();
			expect(existsSync(runDir)).toBe(true);
		} finally {
			thread.kill();
		}
	});
});

test("a settled receipt is kept without its brief; a running one keeps it", () => {
	const directory = mkdtempSync(join(tmpdir(), "lane-receipt-brief-"));
	try {
		const item = "0c3f7a2e-6c1d-4b8a-9f3e-2a5d8e1b7c40";
		const telemetry = {
			brief: "do the task",
			finalMessage: "done",
			corrections: ["again"],
		};
		for (const [version, phase] of [
			[1, "settled"],
			[2, "running"],
		] as const)
			writeFileSync(
				join(directory, `${item}-${version}.json`),
				JSON.stringify({ itemId: item, version, phase, telemetry }),
			);
		const rows = readLaneReceipts(directory).receipts.sort(
			(a, b) => a.version - b.version,
		);
		expect(rows[0]!.telemetry).toMatchObject({
			brief: "",
			finalMessage: "done",
			corrections: [],
		});
		expect(rows[1]!.telemetry).toMatchObject(telemetry);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("weekly scans omit archived receipts while targeted resume restores the same session", () => {
	const directory = mkdtempSync(join(tmpdir(), "lane-archive-"));
	try {
		const itemId = "0c3f7a2e-6c1d-4b8a-9f3e-2a5d8e1b7c40";
		const path = activeReceiptPath(directory, itemId, 1);
		const data = JSON.stringify({
			itemId,
			version: 1,
			phase: "settled",
			outcome: "succeeded",
			session: "codex:fixture",
		});
		writeFileSync(path, data);
		const row = readLaneReceipts(directory).receipts[0]!;
		const now = Date.now();
		expect(archiveReceipt(directory, row, false, now)).toBeUndefined();
		const later = now + 8 * 86400000;
		expect(
			archiveReceipt(
				directory,
				{ ...row, completionPending: true },
				false,
				later,
			),
		).toBeUndefined();
		expect(archiveReceipt(directory, row, false, later)).toBeTruthy();
		expect(readLaneReceipts(directory).receipts).toHaveLength(0);
		expect(
			readLaneReceipts(directory, undefined, itemId).receipts[0]?.session,
		).toBe("codex:fixture");
		expect(readFileSync(activeReceiptPath(directory, itemId, 1), "utf8")).toBe(
			data,
		);
		expect(readLaneReceipts(directory).receipts).toHaveLength(1);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});
