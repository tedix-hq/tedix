import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import * as fsPromises from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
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
afterAll(() => {
	for (const path of fixtureDirectories)
		rmSync(path, { recursive: true, force: true });
});

const ITEM = "11111111-2222-4333-8444-555555555555";
const HOUR = 60 * 60_000;
const DAY = 24 * HOUR;

interface Fixture {
	base: string;
	configDir: string;
	dispatcherDir: string;
	source: string;
	runsDir: string;
}

/** A dispatcher directory with one settled run whose checkout is a worktree. */
function fixture(options: { settled?: boolean } = {}): Fixture {
	const base = mkdtempSync(join(tmpdir(), "tedix-retention-test-"));
	fixtureDirectories.push(base);
	const configDir = join(base, ".tedix");
	const dispatcherDir = join(configDir, "dispatchers", "runner-key");
	const runsDir = join(dispatcherDir, "runs");
	const runDir = join(runsDir, `${ITEM}-1`);
	const repo = join(runDir, "repo");
	const source = join(base, "source");
	const remote = join(base, "remote.git");
	mkdirSync(runsDir, { recursive: true });
	mkdirSync(dispatcherDir, { recursive: true });
	git(base, ["init", "--bare", remote]);
	git(base, ["init", "-b", "main", source]);
	git(source, ["config", "user.name", "Tedix Test"]);
	git(source, ["config", "user.email", "test@tedix.dev"]);
	writeFileSync(join(source, ".gitignore"), "node_modules/\ndist/\n");
	writeFileSync(join(source, "README.md"), "fixture\n");
	git(source, ["add", "."]);
	git(source, ["commit", "-m", "fixture"]);
	git(source, ["remote", "add", "origin", remote]);
	git(source, ["push", "-u", "origin", "main"]);
	git(source, ["worktree", "add", repo, "-b", "lane/test"]);
	const phase = options.settled === false ? "running" : "settled";
	writeFileSync(
		join(dispatcherDir, `${ITEM}-1.json`),
		JSON.stringify({ phase, repo }),
	);
	return { base, configDir, dispatcherDir, source, runsDir };
}

function envOf(f: Fixture): NodeJS.ProcessEnv {
	return { TEDIX_CONFIG_DIR: f.configDir };
}

test("capServiceLogs rotates an oversized desktop supervisor log", () => {
	const configDir = mkdtempSync(join(tmpdir(), "tedix-retention-test-"));
	fixtureDirectories.push(configDir);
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

describe("runRetention compaction", () => {
	test("an unsettled Attempt keeps its idle folder after its process exits", async () => {
		const f = fixture({ settled: false });
		const repo = join(f.runsDir, `${ITEM}-1`, "repo");
		mkdirSync(join(repo, "node_modules"));
		writeFileSync(join(repo, "node_modules", "x"), "x");
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 10 * DAY,
		});
		expect(report.compactedDirs).toBe(0);
		expect(report.expiredRuns).toBe(0);
		expect(existsSync(join(repo, "node_modules", "x"))).toBe(true);
	});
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
		expect(refs()).toContain("refs/lane-evicted/old/repo");

		const applied = await runRetention({ env: envOf(f) });
		expect(applied.evictedRefsPruned).toBe(1);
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
				freeDiskBytes: () => 0,
			});
			expect(report.expiredRuns).toBe(0);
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
						name: `${ITEM}-1`,
						reason: "protected",
						detail: "another process holds its run lock",
					},
					{ name: `${ITEM}-9`, reason: "unsettled", detail: "no receipt" },
				]),
			);
			expect(report.pressure?.held?.[0]?.bytes).toBeGreaterThan(0);
			expect(existsSync(join(f.runsDir, `${ITEM}-1`, "repo", ".git"))).toBe(
				true,
			);
		} finally {
			lock.release();
		}
	});

	test("keeps a settled checkout while its receipt retains it for retry", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		writeFileSync(
			join(f.dispatcherDir, `${ITEM}-1.json`),
			JSON.stringify({
				phase: "settled",
				outcome: "failed",
				retentionSettledAt: Date.now(),
				repo,
			}),
		);
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 4 * DAY,
			freeDiskBytes: () => Number.MAX_SAFE_INTEGER,
		});
		expect(report.expiredRuns).toBe(0);
		expect(existsSync(join(repo, ".git"))).toBe(true);
		expect(existsSync(runDir)).toBe(true);
	});

	test("disk pressure evicts a retry checkout after saving its commits for the retry", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		git(repo, ["config", "user.name", "Tedix Test"]);
		git(repo, ["config", "user.email", "test@tedix.dev"]);
		writeFileSync(join(repo, "change.txt"), "unpushed\n");
		git(repo, ["add", "change.txt"]);
		git(repo, ["commit", "-m", "unpushed"]);
		const commit = git(repo, ["rev-parse", "HEAD"]);
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		writeFileSync(
			join(f.dispatcherDir, `${ITEM}-1.json`),
			JSON.stringify({
				phase: "deferred",
				outcome: "failed",
				retentionSettledAt: Date.now(),
				repo,
			}),
		);
		const report = await runRetention({
			env: envOf(f),
			freeDiskBytes: () => 0,
		});
		expect(report.pressure?.expiredRuns).toBe(1);
		expect(existsSync(runDir)).toBe(false);
		expect(
			git(f.source, ["rev-parse", `refs/lane-evicted/${ITEM}-1/repo`]),
		).toBe(commit);
	});

	test("storage cleanup rechecks a retry receipt before deleting an expired folder", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		const expired = `${runDir}.expired-${Date.now() - HOUR}`;
		renameSync(runDir, expired);
		writeFileSync(
			join(f.dispatcherDir, `${ITEM}-1.json`),
			JSON.stringify({
				phase: "settled",
				outcome: "failed",
				retentionSettledAt: Date.now(),
				repo,
			}),
		);
		const report = await runRetention({ env: envOf(f) });
		expect(report.protectedRuns.join()).toContain(
			"run is not settled or is retained for retry",
		);
		expect(existsSync(expired)).toBe(true);
	});

	test("archive retention rechecks the current receipt before pruning", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		const archive = join(f.dispatcherDir, "archive");
		mkdirSync(archive);
		const archived = join(archive, `${ITEM}-1-${Date.now() - 4 * DAY}`);
		renameSync(runDir, archived);
		writeFileSync(
			join(f.dispatcherDir, `${ITEM}-1.json`),
			JSON.stringify({
				phase: "settled",
				outcome: "failed",
				retentionSettledAt: Date.now(),
				repo,
			}),
		);
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 4 * DAY,
		});
		expect(report.archivesDeleted).toBe(0);
		expect(existsSync(archived)).toBe(true);
	});

	test("reports failed removals and continues pruning and rotating logs", async () => {
		const f = fixture({ settled: false });
		const archive = join(f.dispatcherDir, "archive");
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
			expect(report.archivesDeleted).toBe(0);
			expect(existsSync(join(archive, badArchive))).toBe(true);
			expect(existsSync(`${log}.1`)).toBe(true);
			expect(report.restorePointsPruned).toBe(1);
			expect(existsSync(join(points, badPoint))).toBe(true);
			expect(existsSync(join(points, goodPoint))).toBe(false);
		} finally {
			remove.mockRestore();
		}
	});

	test("an archive named by a bare UUID uses its mtime, receipt and lock", async () => {
		const configDir = mkdtempSync(join(tmpdir(), "tedix-retention-test-"));
		fixtureDirectories.push(configDir);
		const dispatcherDir = join(configDir, "dispatchers", "runner-key");
		const archived = join(dispatcherDir, "archive", ITEM);
		const repo = join(dispatcherDir, "runs", ITEM, "repo");
		// The last UUID segment is numeric, just like an archive timestamp.
		mkdirSync(archived, { recursive: true });
		const now = Date.now();
		const run = () =>
			runRetention({
				env: { TEDIX_CONFIG_DIR: configDir },
				now: now + 4 * DAY,
			});
		expect((await run()).archivesDeleted).toBe(0);

		const receipt = join(dispatcherDir, `${ITEM}-1.json`);
		const settle = (outcome: string) =>
			writeFileSync(
				receipt,
				JSON.stringify({
					phase: "settled",
					outcome,
					retentionSettledAt: now,
					repo,
				}),
			);
		settle("failed");
		expect((await run()).archivesDeleted).toBe(0);

		settle("succeeded");
		const lock = tryRunFolderLock(dispatcherDir, ITEM)!;
		try {
			expect((await run()).archivesDeleted).toBe(0);
		} finally {
			lock.release();
		}
		expect((await run()).archivesDeleted).toBe(1);
		expect(existsSync(archived)).toBe(false);
	});

	test("supervisor archive cap keeps a run whose receipt retains it for retry", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		const archive = join(f.dispatcherDir, "archive");
		const archived = join(archive, `${ITEM}-1-1`);
		mkdirSync(archive);
		renameSync(runDir, archived);
		writeFileSync(
			join(f.dispatcherDir, `${ITEM}-1.json`),
			JSON.stringify({
				phase: "settled",
				outcome: "failed",
				retentionSettledAt: Date.now(),
				repo,
			}),
		);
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
				freeDiskBytes: () => 0,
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
			name: "no Attempt",
			age: 2 * HOUR,
			row: { phase: "deferred", admissionState: "not_sent" },
			released: true,
		},
		{
			name: "unconfirmed settlement",
			age: 2 * HOUR,
			row: { phase: "settling", attemptId: "attempt", outcome: "failed" },
			released: true,
		},
		{
			name: "recent checkout",
			age: 0,
			row: { phase: "deferred" },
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
			const run = join(f.runsDir, `${ITEM}-1`);
			const repo = join(run, "repo");
			const receipt = join(f.dispatcherDir, `${ITEM}-1.json`);
			const savedReceipt = row
				? JSON.stringify({ ...row, itemId: ITEM, version: 1, repo })
				: undefined;
			if (savedReceipt) writeFileSync(receipt, savedReceipt);
			else rmSync(receipt);
			writeFileSync(join(run, "result.log"), "run result");
			mkdirSync(join(run, "evidence"));
			writeFileSync(join(run, "evidence", "proof.json"), "{}");
			writeFileSync(join(repo, "README.md"), "uncommitted work\n");
			const then = new Date(Date.now() - age);
			utimesSync(repo, then, then);
			const interruptedRemoval = join(run, "repo.orphan-removed-1");
			mkdirSync(interruptedRemoval);
			utimesSync(interruptedRemoval, then, then);
			const events: string[] = [];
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
					freeDiskBytes: () => 0,
					t3Threads: {} as never,
				},
				(event, _item, detail) => events.push(`${event}: ${detail}`),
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
			expect(readFileSync(join(run, "result.log"), "utf8")).toBe("run result");
			expect(readFileSync(join(run, "evidence", "proof.json"), "utf8")).toBe(
				"{}",
			);
			expect(
				existsSync(receipt) ? readFileSync(receipt, "utf8") : undefined,
			).toBe(savedReceipt);
			if (released) {
				expect(
					events.find((event) =>
						event.startsWith("checkout-released-unconfirmed:"),
					),
				).toContain("evidence, result.log");
				expect(
					git(f.source, ["show", `refs/lane-evicted/${ITEM}-1/repo:README.md`]),
				).toBe("uncommitted work");
			}
		},
	);

	test("rechecks settlement after the child exits and before deleting a reused checkout", async () => {
		const f = fixture();
		const repo = join(f.runsDir, `${ITEM}-1`, "repo");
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
		expect(report.expiredRuns).toBe(0);
		expect(git(repo, ["rev-parse", "HEAD"])).toBe(
			git(f.source, ["rev-parse", "HEAD"]),
		);
	});

	test("keeps a checkout if the required Git bundle cannot be written", async () => {
		const f = fixture();
		const repo = join(f.runsDir, `${ITEM}-1`, "repo");
		git(repo, ["commit", "--allow-empty", "-m", "Unpushed work"]);
		const head = git(repo, ["rev-parse", "HEAD"]);
		const points = join(f.configDir, "restore-points");
		mkdirSync(join(points, `${ITEM}-1-repo.bundle`), { recursive: true });
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 4 * DAY,
			inUseCheckout: async () => false,
		});
		expect(report.restorePoints).toBe(0);
		expect(report.expiredRuns).toBe(0);
		expect(report.errors.join("\n")).toContain(
			"Cannot write the required Git bundle",
		);
		expect(git(repo, ["rev-parse", "HEAD"])).toBe(head);
		expect(existsSync(join(points, `${ITEM}-1-repo.json`))).toBe(false);
		const refused: string[] = [];
		const removed = await cleanupLaneWorktree(
			f.source,
			repo,
			() => false,
			"terminal",
			(reason) => refused.push(reason),
			() => createRestorePoint(repo, `${ITEM}-1`, f.configDir),
		);
		expect(removed).toBe(false);
		expect(refused.join("\n")).toContain(
			"Cannot write the required Git bundle",
		);
		expect(git(repo, ["rev-parse", "HEAD"])).toBe(head);
	});

	test("storage clean expires a run and keeps its untracked nested Git checkout", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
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

		writeFileSync(
			join(f.dispatcherDir, `${ITEM}-1.json`),
			JSON.stringify({
				phase: "settled",
				repo,
				retentionSettledAt: Date.now() - 4 * DAY,
			}),
		);
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		const compaction = await runRetention({
			env: envOf(f),
			now: Date.now() - 2 * DAY,
			freeDiskBytes: () => 1_000_000_000_000,
		});
		expect(compaction.errors).toEqual([]);
		expect(compaction.compactedDirs).toBe(0);
		const config = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = f.configDir;
		const log = spyOn(console, "log").mockImplementation(() => {});
		try {
			const exit = await runStorageCommand(["clean", "--json"]);
			expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
				errors: [],
				expiredRuns: 1,
				restorePoints: 1,
			});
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
			`${ITEM}-1-repo-files`,
			nestedPath,
		);
		expect(git(restored, ["rev-parse", "HEAD"])).toBe(head);
		expect(git(restored, ["show", "HEAD:dist/work.txt"])).toBe("unpushed");
		expect(git(restored, ["show", ":dist/work.txt"])).toBe("staged");
		expect(readFileSync(join(restored, "dist", "work.txt"), "utf8")).toBe(
			"unstaged",
		);
		expect(readFileSync(join(restored, "notes.txt"), "utf8")).toBe("untracked");
	});

	test("a settled run expires after 3 days and keeps unpushed work as a restore point", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		writeFileSync(join(repo, "unpushed.txt"), "keep me");
		git(repo, ["add", "unpushed.txt"]);
		git(repo, [
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-m",
			"unpushed work",
		]);
		mkdirSync(join(runDir, "task"));
		writeFileSync(join(runDir, "task", "notes.txt"), "task data");
		// cleanupLaneWorktree only evicts a checkout idle for an hour.
		const old = new Date(Date.now() - 2 * HOUR);
		utimesSync(repo, old, old);
		const report = await runRetention({
			env: envOf(f),
			now: Date.now() + 4 * DAY,
			// The sandboxed test host cannot spawn `ps`; the kernel cwd probe
			// in pathInUse still guards the run folder itself.
			inUseCheckout: async () => false,
		});
		expect(report.expiredRuns).toBe(1);
		expect(existsSync(runDir)).toBe(false);
		const points = join(f.configDir, "restore-points");
		const names = execFileSync("ls", [points], { encoding: "utf8" })
			.trim()
			.split("\n");
		expect(names.some((name) => name.endsWith(".bundle"))).toBe(true);
		expect(names.some((name) => name.endsWith(".json"))).toBe(true);
		expect(names.some((name) => name.endsWith("-task"))).toBe(true);
		// The bundle carries the unpushed commit.
		const bundle = names.find((name) => name.endsWith(".bundle"))!;
		const verified = execFileSync(
			"git",
			["bundle", "verify", join(points, bundle)],
			{ encoding: "utf8", env: detachedGitEnv() },
		);
		expect(verified).toContain("The bundle contains this ref");
		const future = Date.now() + 95 * DAY;
		const pruned = await runRetention({ env: envOf(f), now: future });
		expect(pruned.restorePointsPruned).toBe(names.length);
		for (const name of names)
			expect(existsSync(join(points, name))).toBe(false);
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
	function quietRun(f: Fixture, receipt: Record<string, unknown>, by: number) {
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		mkdirSync(join(repo, "node_modules"));
		writeFileSync(join(repo, "node_modules", "x"), "x");
		const file = join(f.dispatcherDir, `${ITEM}-1.json`);
		writeFileSync(file, JSON.stringify({ repo, ...receipt }));
		age(runDir, by);
		utimesSync(file, new Date(Date.now() - by), new Date(Date.now() - by));
		return { runDir, repo };
	}

	const SESSION = "t3:thread";
	const ATTEMPT = "11111111-2222-4333-8444-666666666666";
	const missingThread = { threads: async () => [] };
	// Free disk below the pressure target would expire these runs before
	// compaction runs; hosted runners have less free disk than that.
	const ampleDisk = () => Number.MAX_SAFE_INTEGER;

	test("compacts a run whose host thread is gone", async () => {
		const f = fixture({ settled: false });
		const { repo } = quietRun(
			f,
			{ phase: "running", session: SESSION },
			3 * DAY,
		);
		const report = await runRetention({
			env: envOf(f),
			readers: missingThread,
			freeDiskBytes: ampleDisk,
		});
		expect(report.compactedDirs).toBe(1);
		expect(existsSync(join(repo, "node_modules", "x"))).toBe(false);
	});

	test("keeps a recently used checkout even after its host thread is gone", async () => {
		const f = fixture({ settled: false });
		const { repo } = quietRun(
			f,
			{ phase: "running", session: SESSION },
			3 * DAY,
		);
		utimesSync(join(repo, "README.md"), new Date(), new Date());
		const report = await runRetention({
			env: envOf(f),
			readers: missingThread,
			freeDiskBytes: ampleDisk,
		});
		expect(report.compactedDirs).toBe(0);
		expect(existsSync(join(repo, "node_modules", "x"))).toBe(true);
	});

	test("an ended Attempt frees a live-phase receipt even if the host is unreachable", async () => {
		const f = fixture({ settled: false });
		const { repo } = quietRun(
			f,
			{ phase: "running", session: SESSION, attemptId: ATTEMPT },
			3 * HOUR,
		);
		const report = await runRetention({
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
		expect(report.compactedDirs).toBe(1);
		expect(existsSync(join(repo, "node_modules", "x"))).toBe(false);
	});

	test("disk pressure expires a stale live run and a deferred failed run without a settle time", async () => {
		for (const receipt of [
			{ phase: "running", session: SESSION },
			{ phase: "deferred", outcome: "failed" },
			{ phase: "deferred", outcome: "cancelled" },
		]) {
			const f = fixture({ settled: false });
			const { runDir } = quietRun(f, receipt, 2 * DAY);
			const report = await runRetention({
				env: envOf(f),
				freeDiskBytes: () => 0,
				readers: missingThread,
			});
			expect(report.pressure?.expiredRuns).toBe(1);
			expect(existsSync(runDir)).toBe(false);
		}
	});

	test("disk pressure keeps an old pid-less receipt when its host thread is busy", async () => {
		const f = fixture({ settled: false });
		const { runDir, repo } = quietRun(
			f,
			{ phase: "running", session: SESSION, attemptId: ATTEMPT },
			2 * DAY,
		);
		const report = await runRetention({
			env: envOf(f),
			freeDiskBytes: () => 0,
			readers: {
				threads: async (view) =>
					view ? [] : [{ id: "thread", busy: true, worktreePath: repo }],
				attempt: async () => ({
					id: ATTEMPT,
					runtimeState: "expired",
					outcome: null,
					finishedAt: null,
					expiresAt: null,
				}),
			},
		});
		expect(report.pressure?.expiredRuns).toBe(0);
		expect(report.pressure?.held?.[0]).toMatchObject({
			name: `${ITEM}-1`,
			reason: "live",
		});
		expect(existsSync(runDir)).toBe(true);
	});

	test("an archived thread alone does not prove that its Attempt ended", async () => {
		const f = fixture({ settled: false });
		const { runDir, repo } = quietRun(
			f,
			{ phase: "running", session: SESSION },
			2 * DAY,
		);
		const report = await runRetention({
			env: envOf(f),
			freeDiskBytes: () => 0,
			readers: {
				threads: async (view) =>
					view === "archived"
						? [{ id: "thread", busy: false, worktreePath: repo }]
						: [],
			},
		});
		expect(report.pressure?.expiredRuns).toBe(0);
		expect(existsSync(runDir)).toBe(true);
	});

	test("a process left in a run settled for days does not hold it under disk pressure", async () => {
		const f = fixture();
		const runDir = join(f.runsDir, `${ITEM}-1`);
		const repo = join(runDir, "repo");
		const file = join(f.dispatcherDir, `${ITEM}-1.json`);
		age(runDir, 2 * DAY);
		const held = (settledAt: number) =>
			writeFileSync(
				file,
				JSON.stringify({
					phase: "settled",
					retentionSettledAt: settledAt,
					repo,
					session: SESSION,
				}),
			);
		const thread = spawn("sleep", ["60"], { cwd: repo });
		try {
			held(Date.now() - HOUR);
			const recent = await runRetention({
				env: envOf(f),
				freeDiskBytes: () => 0,
				readers: missingThread,
			});
			expect(recent.pressure?.expiredRuns).toBe(0);
			expect(existsSync(runDir)).toBe(true);
			held(Date.now() - 2 * DAY);
			const old = await runRetention({
				env: envOf(f),
				freeDiskBytes: () => 0,
				readers: missingThread,
			});
			expect(old.pressure?.expiredRuns).toBe(1);
			expect(existsSync(runDir)).toBe(false);
		} finally {
			thread.kill();
		}
	});
});
