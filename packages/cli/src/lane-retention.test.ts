import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "bun:test";
import { cleanupLaneWorktree } from "./lane-worktree";
import { detachedGitEnv } from "../../../scripts/oss/git-env";
import { createRestorePoint, runRetention } from "./lane-retention";
import { tryRunFolderLock } from "./lane-run-guard";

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

describe("runRetention expiry", () => {
	test("keeps a checkout claimed by a retry before it replaces the settled receipt", async () => {
		const f = fixture();
		const lock = tryRunFolderLock(f.dispatcherDir, ITEM)!;
		try {
			const report = await runRetention({
				env: envOf(f),
				freeDiskBytes: () => 0,
			});
			expect(report.expiredRuns).toBe(0);
			expect(existsSync(join(f.runsDir, `${ITEM}-1`, "repo", ".git"))).toBe(
				true,
			);
		} finally {
			lock.release();
		}
	});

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
