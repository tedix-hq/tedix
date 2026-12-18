import { describe, expect, it, spyOn } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { writeWorkspaceCredentials } from "./credential-store";
import { gitCommonDir } from "./lane-git";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import { landedDeployments } from "./lane-deployments";
import { canPushRetainedLane, checkoutRepository } from "./lane-landing";
import { fetchLaneMain } from "./lane-source-refresh";
import {
	provisionLaneWorktree,
	refreshRetainedLaneWorktree,
} from "./lane-worktree";
import { defaultDeps } from "./runner-deps";
import {
	fixture,
	fixtureCleanup,
	gitFixture,
	item,
	options,
	readReceipt,
	saveReceipt,
} from "./runner-serve.test-support";

it("requires product deployment ancestry for the checkout's own repository", async () => {
	const { root, repo, git } = gitFixture();
	const commit = (message: string) => {
		const path = message === "first landed commit" ? "apps/api" : "apps/mcp";
		mkdirSync(join(repo, path), { recursive: true });
		writeFileSync(join(repo, path, "source.ts"), message);
		git(["add", "."]);
		git([
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			message,
		]);
		return git(["rev-parse", "HEAD"]);
	};
	const first = commit("first landed commit");
	const second = commit("second landed commit");
	const descendant = commit("deployed descendant");
	git(["push", "origin", "main"]);
	const env = {
		TEDIX_CONFIG_DIR: join(root, "config"),
		TEDIX_API_URL: "https://api.example.test:8443/v1/",
		TEDIX_MCP_URL: undefined,
		TEDIX_LANE_VERIFY_HEALTH_URLS: undefined,
	};
	const previousEnv = Object.keys(env).map(
		(key) => [key, process.env[key]] as const,
	);
	fixtureCleanup.push(async () => {
		for (const [key, value] of previousEnv) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	writeWorkspaceCredentials("acme", {
		loginId: "fixture",
		mcpUrl: "https://gateway.example.test/connect/mcp?tenant=acme",
	});
	// Each service proves its own changes. A deployed descendant also counts.
	await expect(
		landedDeployments(
			repo,
			[first, second],
			undefined,
			options.scope,
			async (url) =>
				Response.json({
					deployedSha: url.includes("api.example") ? descendant : second,
				}),
		),
	).resolves.toEqual([
		{ url: "https://api.example.test:8443/health", sha: descendant },
		{ url: "https://gateway.example.test/health", sha: second },
	]);

	const url = "https://live.example.test/custom-health";
	process.env.TEDIX_LANE_VERIFY_HEALTH_URLS = `  ${url}  ${url}  `;
	const targets: string[] = [];
	await expect(
		landedDeployments(
			repo,
			[first, second],
			undefined,
			options.scope,
			async (target) => {
				targets.push(target);
				return Response.json({ deployedSha: first });
			},
		),
	).rejects.toThrow(second);
	expect(targets).toEqual([url]);
	await expect(
		landedDeployments(
			repo,
			[first],
			"example/operations",
			options.scope,
			async () => Response.json({ deployedSha: descendant }),
		),
	).rejects.toThrow("requires the checkout's GitHub origin");
});

it("reuses a prepared checkout with the dispatcher's lock", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);

	const trace = join(root, "git-trace");
	const previousTrace = process.env.GIT_TRACE;
	process.env.GIT_TRACE = trace;
	try {
		expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
	} finally {
		if (previousTrace === undefined) delete process.env.GIT_TRACE;
		else process.env.GIT_TRACE = previousTrace;
	}
	expect(readFileSync(trace, "utf8")).not.toContain("git worktree lock");
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked Tedix dispatcher checkout:",
	);
}, 30_000);

it("leaves an externally locked checkout untouched and provisions beside it", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	git(["worktree", "add", "--detach", destination]);
	git(["worktree", "lock", "--reason", "operator hold", destination]);
	const originalHead = git(["rev-parse", "HEAD"], destination);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"advance main",
	]);
	git(["push", "origin", "main"]);

	expect(await provisionLaneWorktree(repo, destination)).toBe(
		`${destination}-2`,
	);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(originalHead);
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked operator hold",
	);
}, 30_000);

it("keeps a registered worktree holding unlanded commits and provisions beside it", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	git(["worktree", "add", "--detach", destination]);
	git(
		["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "local"],
		destination,
	);
	const local = git(["rev-parse", "HEAD"], destination);
	expect(await refreshRetainedLaneWorktree(repo, destination)).toBeUndefined();
	expect(await provisionLaneWorktree(repo, destination)).toBe(
		`${destination}-2`,
	);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(local);
}, 30_000);

it("requires clean local commits belonging to the Work Item", async () => {
	const { repo, git } = gitFixture();
	const workId = item().id;
	const session = "local:fictional";
	writeFileSync(join(repo, "bun.lock"), "");
	git(["add", "bun.lock"]);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"-m",
		"Work change",
		"-m",
		`Work-Item: ${workId}\nAgent-Session: ${session}`,
	]);
	expect(await canPushRetainedLane(repo, workId, session)).toBe(true);
	expect(await canPushRetainedLane(repo, workId, "local:other")).toBe(false);
	writeFileSync(join(repo, "bun.lock"), "uncommitted");
	expect(await canPushRetainedLane(repo, workId, session)).toBe(false);
	git(["restore", "bun.lock"]);
	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"Unrelated change",
	]);
	expect(await canPushRetainedLane(repo, workId, session)).toBe(false);
});

it("places lane locks in the source's Git folder even when Git answers with a relative path", async () => {
	const { root, repo } = gitFixture();
	const bin = join(root, "bin");
	mkdirSync(bin);
	writeFileSync(join(bin, "git"), '#!/bin/sh\necho "${GIT_STUB_ANSWER}"\n', {
		mode: 0o755,
	});
	const previous = {
		path: process.env.PATH,
		answer: process.env.GIT_STUB_ANSWER,
	};
	process.env.PATH = `${bin}:${previous.path}`;
	try {
		process.env.GIT_STUB_ANSWER = ".git";
		expect(await gitCommonDir(repo)).toBe(join(repo, ".git"));
		process.env.GIT_STUB_ANSWER = ".";
		expect(await gitCommonDir(repo)).toBe(repo);
		process.env.GIT_STUB_ANSWER = "";
		await expect(gitCommonDir(repo)).rejects.toThrow("no common directory");
	} finally {
		process.env.PATH = previous.path;
		if (previous.answer === undefined) delete process.env.GIT_STUB_ANSWER;
		else process.env.GIT_STUB_ANSWER = previous.answer;
	}
});

it("reuses a recent origin/main when the refresh fetch fails", async () => {
	const { root, repo, git } = gitFixture();
	const head = git(["rev-parse", "HEAD"]);
	expect(await provisionLaneWorktree(repo, join(root, "first"))).toBe(
		join(root, "first"),
	);
	git(["remote", "set-url", "origin", join(root, "missing.git")]);
	const stamp = join(repo, ".git", "tedix-source-refreshed");
	const age = (minutes: number) => {
		const at = new Date(Date.now() - minutes * 60_000);
		utimesSync(stamp, at, at);
	};

	age(5);
	const logs: string[] = [];
	const second = join(root, "second");
	expect(
		await provisionLaneWorktree(repo, second, (line) => logs.push(line)),
	).toBe(second);
	expect(git(["rev-parse", "HEAD"], second)).toBe(head);
	expect(logs.join("\n")).toContain("reused because the refresh failed");

	age(20);
	await expect(
		provisionLaneWorktree(repo, join(root, "third")),
	).rejects.toThrow("missing.git");
}, 30_000);

it("fetches origin/main again when a recent stamp has no resolvable base", async () => {
	const { root, repo, git } = gitFixture();
	const head = git(["rev-parse", "HEAD"]);
	expect(await provisionLaneWorktree(repo, join(root, "first"))).toBe(
		join(root, "first"),
	);
	git(["update-ref", "-d", "refs/remotes/origin/main"]);

	const logs: string[] = [];
	const destination = join(root, "recovered");
	expect(
		await provisionLaneWorktree(repo, destination, (line) => logs.push(line)),
	).toBe(destination);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(head);
	expect(logs.join("\n")).toContain("origin/main fetched");
}, 30_000);

it("prepares from the fetched origin/main when the source checkout cannot move", async () => {
	const { root, repo, git } = gitFixture();
	const before = git(["rev-parse", "HEAD"]);
	const other = join(root, "other");
	git(["clone", join(root, "origin.git"), other], root);
	git(
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"commit",
			"--allow-empty",
			"-m",
			"landed",
		],
		other,
	);
	git(["push", "origin", "main"], other);
	const landed = git(["rev-parse", "HEAD"], other);
	// Another Git command holds the source index, so the merge fails.
	writeFileSync(join(repo, ".git", "index.lock"), "");

	const logs: string[] = [];
	const checkout = join(root, "checkout");
	const [refresh, joined, prepared] = await Promise.all([
		fetchLaneMain(repo),
		fetchLaneMain(repo),
		provisionLaneWorktree(repo, checkout, (line) => logs.push(line)),
	]);
	expect(refresh.fetched).toBe(true);
	expect(refresh.fetchMs).toBeNumber();
	expect(refresh.sourceUpdateError).toContain("merge --ff-only");
	expect(joined.sourceUpdateError).toBe(refresh.sourceUpdateError);
	expect(joined.fetchMs).toBe(refresh.fetchMs);
	expect(joined.fetched).toBe(false);
	expect(joined.joined).toBe(true);
	expect(prepared).toBe(checkout);
	expect(git(["rev-parse", "HEAD"], checkout)).toBe(landed);
	expect(git(["rev-parse", "HEAD"])).toBe(before);
	expect(logs.join("\n")).toContain("source checkout not moved forward");
}, 30_000);

it("provisions when a lane folder exists without a worktree record", async () => {
	const { root, repo, git } = gitFixture();
	const destination = join(root, "repo");
	const leftover = join(root, "lane-3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c10");
	mkdirSync(leftover);
	writeFileSync(join(leftover, ".git"), `gitdir: ${join(root, "gone")}\n`);

	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked Tedix dispatcher checkout: removed by the dispatcher",
	);
}, 30_000);

it("keeps the registration of a checkout a live process is still preparing", async () => {
	const { root, repo, git } = gitFixture();
	const item = "3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c10";
	const run = join(root, "runs", `${item}-1`);
	mkdirSync(run, { recursive: true });
	writeFileSync(
		join(root, `${item}-1.json`),
		JSON.stringify({ itemId: item, phase: "failed" }),
	);
	const staging = join(run, "lane-3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c11");
	const lock = (pid: number) =>
		git([
			"worktree",
			"lock",
			"--reason",
			`Tedix dispatcher checkout: being prepared by pid ${pid}`,
			staging,
		]);
	git(["worktree", "add", "--detach", staging]);
	lock(process.pid);
	const refused: string[] = [];
	expect(
		await cleanupLaneWorktree(
			repo,
			staging,
			() => false,
			true,
			(reason) => refused.push(reason),
		),
	).toBe(false);
	expect(refused).toEqual(["a process is still preparing the checkout"]);
	expect(git(["worktree", "list", "--porcelain"])).toContain(staging);

	git(["worktree", "unlock", staging]);
	lock(spawnSync(process.execPath, ["-e", ""]).pid);
	expect(await cleanupLaneWorktree(repo, staging, () => false, true)).toBe(
		true,
	);
	expect(git(["worktree", "list", "--porcelain"])).not.toContain(staging);
}, 30_000);

it("removes a settled checkout a stopped removal left without .gitignore and with untracked dependencies", async () => {
	const { root, repo, git } = gitFixture();
	const item = "3f2b8c1e-5d7a-4e9b-8c1d-2a6f4b7e9c20";
	const run = join(root, "runs", `${item}-1`);
	mkdirSync(run, { recursive: true });
	writeFileSync(
		join(root, `${item}-1.json`),
		JSON.stringify({ itemId: item, phase: "settled", outcome: "succeeded" }),
	);
	writeFileSync(join(repo, ".gitignore"), "node_modules\n");
	git(["add", ".gitignore"]);
	git(["commit", "-q", "-m", "ignore"]);
	git(["push", "-q", "origin", "main"]);
	git(["fetch", "-q", "origin"]);
	const checkout = join(run, "repo");
	git(["worktree", "add", "--detach", checkout]);
	rmSync(join(checkout, ".gitignore"));
	mkdirSync(join(checkout, "node_modules/dep"), { recursive: true });
	writeFileSync(join(checkout, "node_modules/dep/index.js"), "");

	expect(
		await cleanupLaneWorktree(repo, checkout, () => false, "terminal"),
	).toBe(true);
	expect(existsSync(checkout)).toBe(false);
	expect(readdirSync(run)).toEqual([]);
	expect(git(["worktree", "list", "--porcelain"])).not.toContain(checkout);
	// Nothing but dependencies was untracked, so no snapshot of them is saved.
	expect(git(["for-each-ref", "refs/lane-evicted"])).toBe("");
}, 30_000);

it("claims repository-bound Work from a registered secondary source", async () => {
	const secondary = gitFixture("runner-repos/web-local");
	const remote = "https://github.com/example/web.git";
	secondary.git([
		"config",
		`url.${join(secondary.root, "origin.git")}.insteadOf`,
		remote,
	]);
	secondary.git(["remote", "set-url", "origin", remote]);
	const f = fixture({ itemCount: 2 });
	f.items[0]!.projectId = "44444444-4444-4444-8444-444444444444";
	f.items[0]!.metadata = {
		executor: "codex",
		laneDispatch: { repository: "Example/Web" },
	};
	f.items[0]!.provenance = { githubFullName: "example/other" };
	f.items[1]!.provenance = { githubFullName: "example/other" };
	f.deps.hasRepository = defaultDeps.hasRepository;
	f.deps.sourceFolders = () =>
		defaultDeps.sourceFolders({ TEDIX_CONFIG_DIR: secondary.root });
	f.deps.repository = checkoutRepository;
	f.deps.provision = provisionLaneWorktree;
	f.control.declareCompleted = false;
	f.control.exitCode = 1;
	f.control.releaseTurnsImmediately = true;
	const runner = f.restart();

	await runner.tick();
	await runner.drain();
	const starts = f.events.filter(
		(event) => event.verb === "start" && event.input,
	);
	expect(starts).toHaveLength(1);
	expect(starts[0]!.args).toContain(f.items[0]!.id);
	expect(starts[0]!.input?.metadata).toMatchObject({
		checkoutRepository: "example/web",
	});
	const receipt = JSON.parse(
		readFileSync(join(f.dir, `${f.items[0]!.id}-2.json`), "utf8"),
	);
	expect(receipt.sourceRepo).toBe(secondary.repo);
	expect(await checkoutRepository(receipt.repo)).toBe("example/web");
	expect(secondary.git(["worktree", "list"])).toContain(receipt.repo);
	// The failed Attempt awaits a retry; only disk pressure may release it.
	expect(
		await cleanupLaneWorktree(f.config.repo, receipt.repo, () => false, true),
	).toBe(false);
	expect(secondary.git(["worktree", "list"])).toContain(receipt.repo);
	expect(
		await cleanupLaneWorktree(
			f.config.repo,
			receipt.repo,
			() => false,
			"pressure",
		),
	).toBe(true);
	expect(secondary.git(["worktree", "list"])).not.toContain(receipt.repo);
}, 30_000);

it("reuses and refreshes the same checkout after a failed Attempt", async () => {
	const { repo: source, git } = gitFixture();
	const f = fixture();
	f.config.repo = source;
	const provision = spyOn(f.deps, "provision").mockImplementation(
		(source, destination) => provisionLaneWorktree(source, destination),
	);
	f.deps.refreshRetainedCheckout = refreshRetainedLaneWorktree;
	f.deps.baseCommit = (repo) => git(["rev-parse", "HEAD"], repo);
	f.control.cleanupRemoves = true;
	f.control.uniqueAttempts = true;
	f.control.declareCompleted = false;
	f.control.exitCode = 1;
	f.control.releaseTurnsImmediately = true;
	const runner = f.restart();

	await runner.tick();
	await runner.drain();
	const first = readReceipt(f.dir);
	expect(first.outcome).toBe("failed");
	expect(f.control.cleanups).toBe(0);
	expect(existsSync(first.repo)).toBe(true);

	git([
		"-c",
		"commit.gpgsign=false",
		"commit",
		"--allow-empty",
		"-m",
		"advance main",
	]);
	git(["push", "origin", "main"]);
	const main = git(["rev-parse", "HEAD"]);
	f.control.history.data = [
		{
			id: first.attemptId,
			externalSessionKey: first.session,
			outcome: "failed",
			metadata: { dispatchVersion: 2 },
		},
	];
	await runner.tick();
	await runner.drain();
	const retry = readReceipt(f.dir);
	expect(retry).toMatchObject({
		repo: first.repo,
		baseCommit: main,
		outcome: "failed",
	});
	expect(retry.attemptId).not.toBe(first.attemptId);
	expect(f.releases).toHaveLength(2);
	expect(git(["rev-parse", "HEAD"], first.repo)).toBe(main);
	expect(provision).toHaveBeenCalledTimes(1);
	expect(f.control.cleanups).toBe(0);
}, 30_000);

it("never sweeps or evicts a checkout whose Attempt process is still live", async () => {
	const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], {
		detached: true,
		stdio: "ignore",
	});
	await once(child, "spawn");
	try {
		const { dispatcher, dir, control } = fixture({ itemCount: 0 });
		const repo = join(dir, "runs", `${item().id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		saveReceipt(dir, {
			phase: "settled",
			outcome: "failed",
			attemptId: "attempt",
			session: "codex:live",
			pid: child.pid,
			repo,
		});
		control.cleanupRemoves = true;
		control.runSize = 100 * 1024 ** 3;
		await dispatcher.tick();
		await dispatcher.drain();
		expect(control.cleanups).toBe(0);
		expect(existsSync(repo)).toBe(true);
	} finally {
		const exited = once(child, "exit");
		process.kill(-child.pid!, "SIGTERM");
		await exited;
	}
});

it("keeps a failed run's checkout for its retry and evicts settled folders first under the cap", async () => {
	const f = fixture({
		capBytes: 3 * 1024 ** 3,
		itemCount: 0,
	});
	const { dir, deps, control } = f;
	const failed = join(dir, "runs", `${item(1).id}-2`, "repo");
	const settled = join(dir, "runs", `${item(2).id}-2`, "repo");
	for (const [repo, work, outcome] of [
		[failed, item(1), "failed"],
		[settled, item(2), "succeeded"],
	] as const) {
		mkdirSync(repo, { recursive: true });
		saveReceipt(
			dir,
			{
				phase: "settled",
				outcome,
				admissionState: "admitted",
				attemptId: `attempt-${work.id}`,
				session: "codex:done",
				repo,
				retentionSettledAt: Date.now(),
			},
			work,
		);
		control.runSizes.set(dirname(repo), 2 * 1024 ** 3);
	}
	// The retry's folder is the older one, which oldest-first eviction took.
	const old = new Date(Date.now() - 3 * 60 * 60_000);
	utimesSync(dirname(failed), old, old);
	const tried = new Set<string>();
	deps.cleanup = (_source, destination) => {
		control.cleanups++;
		// The ordinary sweep refuses once; only the cap's eviction removes.
		if (!tried.has(destination)) {
			tried.add(destination);
			return false;
		}
		rmSync(destination, { recursive: true });
		return true;
	};
	const { dispatcher } = f;
	await dispatcher.tick();
	await dispatcher.drain();
	expect(existsSync(settled)).toBe(false);
	expect(existsSync(failed)).toBe(true);
	expect(tried.has(failed)).toBe(false);
});

it.each([
	["keeps", 0, true],
	["evicts after a day", 25 * 60 * 60_000, false],
] as const)(
	"%s the checkout of a run whose lease expired before its resume",
	async (_label, age, kept) => {
		const { dispatcher, dir, control } = fixture({ itemCount: 0 });
		const repo = join(dir, "runs", `${item(1).id}-2`, "repo");
		mkdirSync(repo, { recursive: true });
		saveReceipt(dir, {
			phase: "deferred",
			outcome: "expired",
			interrupted: true,
			leaseRejected: true,
			admissionState: "admitted",
			attemptId: "attempt-expired",
			session: "claude-code:paused-resume",
			repo,
			retentionSettledAt: Date.now() - age,
		});
		control.cleanupRemoves = true;
		await dispatcher.tick();
		await dispatcher.drain();
		expect(existsSync(repo)).toBe(kept);
	},
);
