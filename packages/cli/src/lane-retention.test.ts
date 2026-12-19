import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { runRetention } from "./lane-retention";
import { capServiceLogs } from "./lane-retention-logs";
import { createRestorePoint } from "./lane-retention-restore";
import { readLaneReceipts } from "./lane-receipt-io";
import { RunMaintenance } from "./lane-run-maintenance";
import { tryRunFolderLock } from "./lane-run-guard";
import { runStorageCommand } from "./storage";

/**
 * MUST spawn git with {@link detachedGitEnv}: the pre-push hook runs suites
 * with `GIT_DIR` pointing at the real repository, and a child git that
 * inherits it ignores its own `cwd`.
 */
function git(cwd: string, args: string[]): string {
	return execFileSync("git", args, {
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
		const remote = join(configDir, "remote.git");
		git(configDir, ["init", "--bare", remote]);
		git(configDir, ["init", "-b", "main", source]);
		git(source, ["config", "user.name", "Tedix Test"]);
		git(source, ["config", "user.email", "test@tedix.dev"]);
		writeFileSync(join(source, ".gitignore"), "node_modules/\ndist/\n");
		writeFileSync(join(source, "README.md"), "fixture\n");
		git(source, ["add", "."]);
		git(source, ["commit", "-m", "fixture"]);
		git(source, ["remote", "add", "origin", remote]);
		git(source, ["push", "-u", "origin", "main"]);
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

test("capServiceLogs rotates an oversized desktop supervisor log", () => {
	const configDir = configFixture();
	const cap = 1024;
	writeFileSync(
		join(configDir, "retention.json"),
		JSON.stringify({ logMaxMB: cap / (1024 * 1024) }),
	);
	const log = join(configDir, "supervisor.app.log");
	const tail = "x".repeat(cap);
	writeFileSync(log, `older output\n${tail}`);

	capServiceLogs({ TEDIX_CONFIG_DIR: configDir });

	expect(lstatSync(log).size).toBeLessThanOrEqual(cap);
	expect(readFileSync(`${log}.1`, "utf8")).toBe(tail);
});

describe("runRetention evicted refs", () => {
	test("deletes refs/lane-evicted older than the keep time and counts them", async () => {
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
		const young = commitAt(10);
		git(f.source, ["update-ref", "refs/lane-evicted/old/repo", old]);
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
			"refs/lane-evicted/old/repo\nrefs/lane-evicted/young/repo",
		);

		await runRetention({ env: envOf(f) });
		expect(refs()).toBe("refs/lane-evicted/young/repo");
	});
});

describe("runRetention expiry", () => {
	test("keeps a checkout claimed by a retry before it replaces the settled receipt", async () => {
		const f = fixture();
		const lock = tryRunFolderLock(f.dispatcherDir, ITEM)!;
		// A run folder without a receipt is held as well, and named.
		mkdirSync(join(f.runsDir, `${ITEM}-9`, "task"), { recursive: true });
		try {
			const report = await runRetention({
				env: envOf(f),
				freeDiskBytes: lowDisk,
			});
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

	test("reports failed removals and continues pruning and rotating logs", async () => {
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
		writeFileSync(
			join(f.configDir, "retention.json"),
			JSON.stringify({ logMaxMB: 1 / 1024 }),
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

			expect(report.errors).toEqual([
				`${badArchive}: permission denied`,
				`${badPoint}: permission denied`,
			]);
			expect(existsSync(`${log}.1`)).toBe(true);
			expect(existsSync(join(points, goodPoint))).toBe(false);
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
		const sweep = () => runRetention({ env: envOf(f), now: now + 4 * DAY });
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
			now: Date.now() + 4 * DAY,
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
		mkdirSync(join(points, `${RUN}-repo.bundle`), { recursive: true });
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 4 * DAY,
			freeDiskBytes: ampleDisk,
			inUseCheckout: async () => false,
		});
		expect(report.errors.join("\n")).toContain(
			"Cannot write the required Git bundle",
		);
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

	test("storage clean expires a run and keeps its untracked nested Git checkout", async () => {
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

		f.writeReceipt({
			phase: "settled",
			retentionSettledAt: Date.now() - 4 * DAY,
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
		expect(existsSync(runDir)).toBe(false);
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
	});

	test("a settled run expires after 3 days and keeps unpushed work as a restore point", async () => {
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
			now: Date.now() + 4 * DAY,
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
		expect(readdirSync(points)).toEqual([]);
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

	test("disk pressure keeps an old pid-less receipt when its host thread is busy", async () => {
		const f = quietRun(
			{ phase: "running", session: SESSION, attemptId: ATTEMPT },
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

	test("a process left in a run settled for days does not hold it under disk pressure", async () => {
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
			expect(existsSync(runDir)).toBe(false);
		} finally {
			thread.kill();
		}
	});
});
