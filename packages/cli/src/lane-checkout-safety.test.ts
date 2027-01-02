import { afterEach, expect, it } from "bun:test";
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
import { MAIN_FETCH_CONFIG } from "../../../scripts/dev/push-fetch";
import { writeWorkspaceCredentials } from "./credential-store";
import { laneCommand } from "./lane-command";
import { landedDeployments } from "./lane-deployments";
import { gitCommonDir, runGit } from "./lane-git";
import { withLaneSourceLock } from "./lane-git-locks";
import { canPushRetainedLane, checkoutRepository } from "./lane-landing";
import {
	existingLaneCommits,
	LaneCommitFetchError,
	landedLaneCommits,
	mainLaneCommits,
	mainWorkCommits,
} from "./lane-landing-commits";
import { fetchLaneMain, queueProofFetch } from "./lane-source-refresh";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import {
	provisionLaneWorktree,
	refreshRetainedLaneWorktree,
} from "./lane-worktree";
import { defaultDeps } from "./runner-deps";
import {
	cleanupRunnerFixtures,
	fixture,
	fixtureCleanup,
	gitFixture,
	item,
	options,
	readReceipt,
	saveReceipt,
	until,
} from "./runner-serve.test-support";

afterEach(cleanupRunnerFixtures);

function commit(
	git: ReturnType<typeof gitFixture>["git"],
	message: string,
	cwd?: string,
) {
	git(
		["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", message],
		cwd,
	);
	return git(["rev-parse", "HEAD"], cwd);
}

it("requires product deployment ancestry for the checkout's own repository", async () => {
	const { root, repo, git } = gitFixture();
	const change = (app: string) => {
		const path = join(repo, "apps", app);
		mkdirSync(path, { recursive: true });
		writeFileSync(join(path, "source.ts"), app);
		git(["add", "."]);
		return commit(git, `change ${app}`);
	};
	const first = change("api");
	const second = change("mcp");
	const descendant = commit(git, "deployed descendant");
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
	await provisionLaneWorktree(repo, destination);

	expect(await provisionLaneWorktree(repo, destination)).toBe(destination);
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
	commit(git, "advance main");
	git(["push", "origin", "main"]);

	expect(await provisionLaneWorktree(repo, destination)).toBe(
		`${destination}-2`,
	);
	expect(git(["rev-parse", "HEAD"], destination)).toBe(originalHead);
	expect(git(["worktree", "list", "--porcelain"])).toContain(
		"locked operator hold",
	);
}, 30_000);

it.each(["unlanded commits", "uncommitted files"] as const)(
	"preserves a retained checkout with %s and provisions beside it",
	async (unfinished) => {
		const { root, repo, git } = gitFixture();
		const destination = join(root, "repo");
		git(["worktree", "add", "--detach", destination]);
		const draft = join(destination, "draft.txt");
		if (unfinished === "unlanded commits") commit(git, "local", destination);
		else writeFileSync(draft, "unfinished work");
		const original = git(["rev-parse", "HEAD"], destination);
		const main = commit(git, "advance main");
		git(["push", "origin", "main"]);

		expect(
			await refreshRetainedLaneWorktree(repo, destination),
		).toBeUndefined();
		const replacement = await provisionLaneWorktree(repo, destination);
		expect(replacement).toBe(`${destination}-2`);
		expect(git(["rev-parse", "HEAD"], replacement)).toBe(main);
		expect(git(["rev-parse", "HEAD"], destination)).toBe(original);
		if (unfinished === "uncommitted files")
			expect(readFileSync(draft, "utf8")).toBe("unfinished work");
	},
	30_000,
);

it("requires clean local commits belonging to the Work Item", async () => {
	const { repo, git } = gitFixture();
	const workId = item().id;
	const session = "local:fictional";
	writeFileSync(join(repo, "bun.lock"), "");
	git(["add", "bun.lock"]);
	commit(git, `Work change\n\nWork-Item: ${workId}\nAgent-Session: ${session}`);
	expect(await canPushRetainedLane(repo, workId, session)).toBe(true);
	expect(await canPushRetainedLane(repo, workId, "local:other")).toBe(false);
	writeFileSync(join(repo, "bun.lock"), "uncommitted");
	expect(await canPushRetainedLane(repo, workId, session)).toBe(false);
	git(["restore", "bun.lock"]);
	commit(
		git,
		`Unrelated change\n\nWork-Item: ${item(2).id}\nAgent-Session: ${session}`,
	);
	expect(await canPushRetainedLane(repo, workId, session)).toBe(false);
});

it("resolves a relative Git common directory against the checkout", async () => {
	const { root, repo } = gitFixture();
	writeFileSync(join(root, "git"), "#!/bin/sh\nprintf '.git\\n'\n", {
		mode: 0o755,
	});
	const path = process.env.PATH;
	process.env.PATH = `${root}:${path}`;
	try {
		expect(await gitCommonDir(repo)).toBe(join(repo, ".git"));
	} finally {
		process.env.PATH = path;
	}
});

// Holds the event loop until the command can answer its time limit, so the
// limit always passes first, however slowly the machine starts the command.
function holdUntilReady(ready: string) {
	const deadline = Date.now() + 20_000;
	while (!existsSync(ready)) {
		if (Date.now() > deadline) throw new Error("the command did not start");
		Bun.sleepSync(10);
	}
}

// On a busy Mac the time limit passes before a finished Git is noticed.
it("keeps the output of a Git that finishes at its time limit", async () => {
	const { root } = gitFixture();
	writeFileSync(
		join(root, "git"),
		`#!/bin/sh\ntrap 'echo answer; exit 0' TERM\n: > "$READY"\nwhile :; do sleep 0.05; done\n`,
		{ mode: 0o755 },
	);
	const ready = join(root, "ready");
	const env = {
		...process.env,
		PATH: `${root}:${process.env.PATH}`,
		READY: ready,
	};
	const answer = runGit(["status"], { timeout: 1, env });
	holdUntilReady(ready);
	expect(await answer).toBe("answer\n");
}, 30_000);

it("keeps stdout and stderr when a lane command succeeds at its time limit", async () => {
	const ready = join(gitFixture().root, "ready");
	const result = laneCommand(
		"/bin/sh",
		[
			"-c",
			`trap 'echo answer; echo diagnostic >&2; exit 0' TERM\n: > "$READY"\nwhile :; do sleep 0.05; done`,
		],
		{ timeout: 1, env: { ...process.env, READY: ready } },
	);
	holdUntilReady(ready);
	expect(await result).toEqual({
		status: 0,
		signal: null,
		error: undefined,
		stdout: "answer\n",
		stderr: "diagnostic\n",
	});
}, 30_000);

it("restores a missing origin/main and falls back to it only while fresh enough", async () => {
	const { root, repo, git } = gitFixture();
	const head = git(["rev-parse", "HEAD"]);
	await fetchLaneMain(repo);
	git(["update-ref", "-d", "refs/remotes/origin/main"]);
	const recovered = await provisionLaneWorktree(repo, join(root, "recovered"));
	expect(git(["rev-parse", "HEAD"], recovered)).toBe(head);

	git(["remote", "set-url", "origin", join(root, "missing.git")]);
	const stamp = join(repo, ".git", "tedix-source-refreshed");
	const age = (minutes: number) => {
		const at = new Date(Date.now() - minutes * 60_000);
		utimesSync(stamp, at, at);
	};

	age(5);
	const fallback = await provisionLaneWorktree(repo, join(root, "fallback"));
	expect(git(["rev-parse", "HEAD"], fallback)).toBe(head);

	age(20);
	await expect(
		provisionLaneWorktree(repo, join(root, "stale")),
	).rejects.toThrow("missing.git");
}, 30_000);

it("maintains the shared source after a fetch and keeps both kinds of saved commit", async () => {
	const { repo, git } = gitFixture();
	git(["config", "maintenance.auto", "false"]);
	const tree = git(["rev-parse", "HEAD^{tree}"]);
	const saved = [
		"refs/workspace-snapshots/saved",
		"refs/lane-evicted/saved",
	].map((ref) => {
		const head = git(["commit-tree", tree, "-p", "HEAD", "-m", ref]);
		git(["update-ref", ref, head]);
		return { ref, head };
	});

	const common = join(repo, ".git");
	// Left by a run that was killed two days ago.
	const lock = join(common, "objects", "maintenance.lock");
	writeFileSync(lock, "");
	const killed = new Date(Date.now() - 48 * 60 * 60_000);
	utimesSync(lock, killed, killed);

	expect((await fetchLaneMain(repo)).fetched).toBe(true);
	const packDir = join(common, "objects", "pack");
	await until(
		() =>
			readdirSync(packDir).some((file) => /^loose-.*\.pack$/.test(file)) &&
			!existsSync(lock),
		6_000,
	);
	git(["commit-graph", "verify"]);
	expect(
		existsSync(
			join(common, "objects", "info", "commit-graphs", "commit-graph-chain"),
		),
	).toBe(true);
	const packed = readFileSync(join(common, "packed-refs"), "utf8");
	const connectivityTips = git([
		...MAIN_FETCH_CONFIG,
		"rev-list",
		"--no-walk",
		"--exclude-hidden=fetch",
		"--all",
	]).split("\n");
	expect(connectivityTips).toContain(git(["rev-parse", "origin/main"]));
	for (const { ref, head } of saved) {
		expect(connectivityTips).not.toContain(head);
		expect(packed).toContain(`${head} ${ref}\n`);
		expect(git(["rev-parse", `${ref}^{commit}`])).toBe(head);
	}
}, 30_000);

it("shares queued proof fetches but never stale results or a failed queue entry", async () => {
	const first = Promise.withResolvers<void>();
	const next = Promise.withResolvers<void>();
	const starts: (() => void)[] = [];
	const request = () =>
		queueProofFetch("shared", async (started) => {
			starts.push(started);
			await (starts.length === 1 ? first : next).promise;
		});
	const waiting = Array.from({ length: 24 }, request);
	expect(starts).toHaveLength(1);
	starts[0]!();
	const later = request();
	expect(starts).toHaveLength(2);
	first.resolve();
	await Promise.all(waiting);
	expect(request()).toBe(later);
	next.reject(new Error("lock unavailable"));
	await expect(later).rejects.toThrow("lock unavailable");
	await queueProofFetch("shared", async (started) => started());
});

it("proves and recovers only work on current main while another operation holds the source lock", async () => {
	const { root, repo, git } = gitFixture();
	const base = git(["rev-parse", "HEAD"]);
	const workItemId = item().id;
	const landed = commit(git, `landed\n\nWork-Item: ${workItemId}`);
	const unrelated = commit(git, `unrelated\n\nWork-Item: ${item(2).id}`);
	git(["push", "origin", "main"]);
	git(["update-ref", "refs/remotes/origin/main", base]);
	const unpublished = commit(git, `unpublished\n\nWork-Item: ${workItemId}`);
	const absent = "1".repeat(40);

	const acquired = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const holder = withLaneSourceLock(repo, "fixture holder", async () => {
		acquired.resolve();
		await release.promise;
	});
	await acquired.promise;
	// Bound any regression that starts waiting for the fixture's lock.
	const proved = async () => {
		expect(
			await landedLaneCommits(
				repo,
				base,
				[absent, unpublished, unrelated].join(" "),
				{
					workItemId,
				},
			),
		).toEqual([landed]);
		expect(await mainWorkCommits(repo, workItemId, base)).toEqual([landed]);
		expect(await mainLaneCommits(repo, [unpublished, landed])).toEqual([
			landed,
		]);
		await expect(mainLaneCommits(repo, [absent])).rejects.toThrow(
			LaneCommitFetchError,
		);
		expect(await existingLaneCommits(repo, [landed])).toContain(
			"checkout has 1 commit",
		);
		expect(git(["rev-parse", "origin/main"])).toBe(base);

		// A later observation must not reuse the former tip, even when the
		// local tracking ref still says that the Work commit was landed.
		git(["update-ref", "refs/remotes/origin/main", unrelated]);
		git(["update-ref", "refs/heads/main", base], join(root, "origin.git"));
		expect(await mainLaneCommits(repo, [landed])).toEqual([]);
		expect(await mainWorkCommits(repo, workItemId, base)).toEqual([]);
	};
	let timeout: ReturnType<typeof setTimeout> | undefined;
	try {
		await Promise.race([
			proved(),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(
					() => reject(new Error("Proof waited for the source lock")),
					8_000,
				);
			}),
		]);
	} finally {
		clearTimeout(timeout);
		release.resolve();
		await holder;
	}
}, 30_000);

it("fetches a missing advertised tip and defers proof when origin cannot be read", async () => {
	const { root, repo, git } = gitFixture();
	const base = git(["rev-parse", "HEAD"]);
	const workItemId = item().id;
	const other = join(root, "other");
	const origin = join(root, "origin.git");
	git(["clone", origin, other], root);
	git(["config", "user.name", "Test"], other);
	git(["config", "user.email", "test@example.com"], other);
	const landed = commit(
		git,
		`landed elsewhere\n\nWork-Item: ${workItemId}`,
		other,
	);
	git(["push", "origin", "main"], other);
	expect(git(["rev-parse", "origin/main"])).toBe(base);
	expect(await mainWorkCommits(repo, workItemId, base)).toEqual([landed]);
	expect(git(["rev-parse", "origin/main"])).toBe(landed);
	git(["remote", "set-url", "origin", join(root, "missing.git")]);
	await expect(mainWorkCommits(repo, workItemId, base)).rejects.toThrow(
		LaneCommitFetchError,
	);
}, 30_000);

it("prepares from the fetched origin/main when the source checkout cannot move", async () => {
	const { root, repo, git } = gitFixture();
	const before = git(["rev-parse", "HEAD"]);
	const other = join(root, "other");
	git(["clone", join(root, "origin.git"), other], root);
	git(["config", "user.name", "Test"], other);
	git(["config", "user.email", "test@example.com"], other);
	const landed = commit(git, "landed", other);
	git(["push", "origin", "main"], other);
	// Another Git command holds the source index, so the merge fails.
	writeFileSync(join(repo, ".git", "index.lock"), "");

	const logs: string[] = [];
	const [, prepared] = await Promise.all([
		fetchLaneMain(repo),
		provisionLaneWorktree(repo, join(root, "checkout"), (line) =>
			logs.push(line),
		),
	]);
	expect(git(["rev-parse", "HEAD"], prepared)).toBe(landed);
	expect(git(["rev-parse", "HEAD"])).toBe(before);
	expect(logs.join("\n")).toContain("source checkout not moved forward");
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
	const clean = () => cleanupLaneWorktree(repo, staging, () => false, true);
	await clean();
	expect(git(["worktree", "list", "--porcelain"])).toContain(staging);

	git(["worktree", "unlock", staging]);
	lock(spawnSync(process.execPath, ["-e", ""]).pid);
	await clean();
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
	commit(git, "ignore dependencies");
	git(["push", "origin", "main"]);
	const checkout = join(run, "repo");
	git(["worktree", "add", "--detach", checkout]);
	rmSync(join(checkout, ".gitignore"));
	mkdirSync(join(checkout, "node_modules/dep"), { recursive: true });
	writeFileSync(join(checkout, "node_modules/dep/index.js"), "");

	await cleanupLaneWorktree(repo, checkout, () => false, "terminal");
	expect(existsSync(checkout)).toBe(false);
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
	const receipt = readReceipt(f.dir, f.items[0]);
	expect(receipt.sourceRepo).toBe(secondary.repo);
	// The failed Attempt awaits a retry; only disk pressure may release it.
	await cleanupLaneWorktree(f.config.repo, receipt.repo, () => false, true);
	expect(secondary.git(["worktree", "list"])).toContain(receipt.repo);
	await cleanupLaneWorktree(
		f.config.repo,
		receipt.repo,
		() => false,
		"pressure",
	);
	expect(secondary.git(["worktree", "list"])).not.toContain(receipt.repo);
}, 30_000);

it("reuses and refreshes the same checkout after a failed Attempt", async () => {
	const { repo: source, git } = gitFixture();
	const f = fixture();
	f.config.repo = source;
	f.deps.provision = provisionLaneWorktree;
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
	expect(existsSync(first.repo)).toBe(true);

	const main = commit(git, "advance main");
	git(["push", "origin", "main"]);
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
	expect(retry).toMatchObject({ repo: first.repo, baseCommit: main });
	expect(retry.attemptId).not.toBe(first.attemptId);
	expect(git(["rev-parse", "HEAD"], first.repo)).toBe(main);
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
	// Evicting one folder must not make the next sweep read the others again.
	expect(
		Object.keys(JSON.parse(readFileSync(join(dir, "run-sizes.state"), "utf8"))),
	).toEqual([`${item(1).id}-2`]);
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
