import {
	afterAll,
	afterEach,
	beforeAll,
	describe,
	expect,
	test,
} from "bun:test";
import { spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import {
	admitTrainLanes,
	suspectLanes,
	readResult,
	recoverTrainResults,
	runTrain,
	type CandidateTiming,
	type TrainTicket,
} from "./push-train";
import { selectPushRangeFiles } from "../ci/push-range-selection.mjs";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});
const env = detachedGitEnv();
// Spawned queue processes must not inherit an ambient Devin headless lane
// marker: it disables lane snapshots, so no train forms and the single-lane
// output the tests reject is what a real lane produces instead.
delete env.TEDIX_DEVIN_HEADLESS;
env.GIT_AUTHOR_NAME = env.GIT_COMMITTER_NAME = "Train Test";
env.GIT_AUTHOR_EMAIL = env.GIT_COMMITTER_EMAIL = "train@example.com";
function git(cwd: string, ...args: string[]): string {
	const result = spawnSync("git", args, { cwd, env, encoding: "utf8" });
	if (result.status !== 0) throw new Error(result.stderr);
	return result.stdout.trim();
}
function branchHead(common: string, branch: string): string {
	return readFileSync(join(common, "refs/heads", branch), "utf8").trim();
}
function fixture(count: number, seed?: (repo: string) => void) {
	const root = mkdtempSync(join(tmpdir(), "push-train-test-"));
	roots.push(root);
	const remote = join(root, "remote.git"),
		repo = join(root, "repo");
	git(root, "init", "--bare", remote);
	git(root, "init", "-b", "main", repo);
	// runTrain creates commits outside the fixture helper's identity environment.
	git(repo, "config", "user.name", "Train Test");
	git(repo, "config", "user.email", "train@example.com");
	writeFileSync(join(repo, "shared"), "base\n");
	mkdirSync(join(repo, "scripts/oss"), { recursive: true });
	writeFileSync(
		join(repo, "scripts/oss/secret-scan.ts"),
		`import { appendFileSync, existsSync } from "node:fs";
appendFileSync(${JSON.stringify(join(root, "scans"))}, process.argv.join(" ") + "\\n");
if (existsSync("secret-marker")) process.exit(1);
`,
	);
	seed?.(repo);
	git(repo, "add", ".");
	git(repo, "commit", "-m", "base");
	git(repo, "remote", "add", "origin", remote);
	git(repo, "push", "-u", "origin", "main");
	const common = join(repo, ".git");
	const hook = join(common, "hooks", "pre-push");
	writeFileSync(
		hook,
		`#!/bin/sh
cat >> '${root}/pushes'
pwd >> '${root}/checkouts'
printf '%s\\n' "$TEDIX_PUSH_TRAIN_RANGES" >> '${root}/ranges'
if test -f '${root}/kill'; then kill -9 "$(cat '${root}/kill')"; rm '${root}/kill'; fi
sleep 0.04
echo 'pre-push-timing: {"name":"fixture gate","outcome":"checked","ms":40}' >&2
if test -f red; then
  if test -f '${root}/names'; then echo 'FAIL red is not allowed' >&2; fi
  exit 1
fi
`,
	);
	chmodSync(hook, 0o755);
	git(repo, "config", "core.hooksPath", join(common, "hooks"));
	const base = branchHead(common, "main");
	const tickets: TrainTicket[] = [];
	for (let i = 0; i < count; i++) {
		const cwd = join(root, `lane-${i}`);
		git(repo, "worktree", "add", "-b", `lane-${i}`, cwd, "main");
		writeFileSync(join(cwd, `file-${i}`), `${i}\n`);
		git(cwd, "add", ".");
		git(
			cwd,
			"commit",
			"-m",
			`lane ${i}\n\nWork-Item: work-${i}\nAgent-Session: session-${i}`,
		);
		const lane = {
			version: 1 as const,
			cwd,
			head: branchHead(common, `lane-${i}`),
			base,
			branch: `refs/heads/lane-${i}`,
			dryRun: false,
		};
		const file = join(root, `ticket-${i}`);
		writeFileSync(file, JSON.stringify(lane));
		tickets.push({ file, result: join(root, `result-${i}`), lane });
	}
	return {
		root,
		remote,
		repo,
		common,
		tickets,
		gates: () =>
			readFileSync(join(root, "pushes"), "utf8").trim().split("\n").length,
	};
}
type TrainFixture = ReturnType<typeof fixture>;

function amend(ticket: TrainTicket, file: string, content: string) {
	writeFileSync(join(ticket.lane.cwd, file), content);
	git(ticket.lane.cwd, "add", ".");
	git(ticket.lane.cwd, "commit", "--amend", "--no-edit");
	ticket.lane.head = git(ticket.lane.cwd, "rev-parse", "HEAD");
}

function trainTest(
	name: string,
	count: number,
	setup: (fixture: TrainFixture) => void,
	run: (fixture: TrainFixture) => void | Promise<void>,
	timeout = 30_000,
) {
	describe(name, () => {
		let f: TrainFixture | undefined;
		beforeAll(() => {
			f = fixture(count);
			setup(f);
			roots.splice(roots.indexOf(f.root), 1);
		});
		afterAll(() => {
			if (f) rmSync(f.root, { recursive: true, force: true });
		});
		test(name, () => run(f!), timeout);
	});
}

test("suspect lanes are those whose files the failure names exactly", () => {
	const lanes = [
		{ lane: "a", files: ["packages/db/src/q.ts", "package.json"] },
		{ lane: "b", files: ["apps/os/package.json"] },
		{ lane: "c", files: ["packages/db/src/q.ts.map"] },
	];
	expect(
		suspectLanes(lanes, "- packages/db/src/q.ts:1109: inArray(…)"),
	).toEqual(["a"]);
	expect(suspectLanes(lanes, "apps/os/package.json is wrong")).toEqual(["b"]);
	expect(suspectLanes(lanes, "nothing named")).toEqual([]);
});

describe("push train with real repositories and hooks", () => {
	test("a timed-out integration checkout retries with one worker and lands the lanes", async () => {
		const f = fixture(2);
		const worktrees = git(f.repo, "worktree", "list", "--porcelain");
		const checkouts = join(f.root, "checkout-attempts");
		writeFileSync(
			join(f.common, "hooks/post-checkout"),
			`#!/bin/sh
workers=$(git config --get checkout.workers)
printf '%s\\n' "$workers" >> '${checkouts}'
if test "$workers" = 4; then sleep 90; fi
`,
			{ mode: 0o755 },
		);
		const readmissions: TrainTicket[][] = [];
		expect(
			await runTrain(f.repo, f.common, f.tickets, undefined, async (batch) => {
				readmissions.push(batch);
				return batch;
			}),
		).toBe(true);
		expect(readFileSync(checkouts, "utf8")).toBe("4\n1\n");
		expect(readmissions).toEqual([f.tickets]);
		expect(f.gates()).toBe(1);
		expect(git(f.repo, "worktree", "list", "--porcelain")).toBe(worktrees);
		for (const [index, ticket] of f.tickets.entries()) {
			expect(readResult(ticket.result)?.code).toBe(0);
			expect(git(f.remote, "show", `main:file-${index}`)).toBe(String(index));
		}
	}, 45_000);

	test("a checkout deadline keeps every lane queued and removes the partial worktree", async () => {
		const f = fixture(2);
		const worktrees = git(f.repo, "worktree", "list", "--porcelain");
		writeFileSync(
			join(f.common, "hooks/post-checkout"),
			"#!/bin/sh\nsleep 30\n",
			{ mode: 0o755 },
		);
		expect(
			await runTrain(
				f.repo,
				f.common,
				f.tickets,
				undefined,
				undefined,
				Date.now() + 3000,
			),
		).toBe(false);
		expect(existsSync(join(f.root, "pushes"))).toBe(false);
		expect(git(f.repo, "worktree", "list", "--porcelain")).toBe(worktrees);
		for (const ticket of f.tickets) {
			expect(readResult(ticket.result)).toBeNull();
			expect(git(ticket.lane.cwd, "rev-parse", "HEAD")).toBe(ticket.lane.head);
			expect(existsSync(ticket.file)).toBe(true);
		}
	}, 30_000);

	test("a worktree checkout lock gives a safe refusal and the next train can retry and land", async () => {
		const f = fixture(2);
		const worktrees = git(f.repo, "worktree", "list", "--porcelain");
		const lock = join(f.common, "refs/heads/fixture-private.lock");
		const unlock = join(f.root, "unlock-on-failure");
		const hook = join(f.common, "hooks/post-checkout");
		writeFileSync(lock, "");
		writeFileSync(
			hook,
			`#!/bin/sh
git update-ref refs/heads/fixture-private HEAD
status=$?
if test "$status" -ne 0 && test -f '${unlock}'; then rm '${lock}'; fi
exit "$status"
`,
			{ mode: 0o755 },
		);
		expect(await runTrain(f.repo, f.common, f.tickets)).toBe(false);
		expect(existsSync(join(f.root, "pushes"))).toBe(false);
		expect(git(f.repo, "worktree", "list", "--porcelain")).toBe(worktrees);
		for (const ticket of f.tickets) {
			expect(readResult(ticket.result)).toEqual({
				code: 1,
				message: expect.stringMatching(
					/^Push refused: integration worktree setup failed \(checkout: Git exit status \d+: a Git lock already exists\)\.$/,
				),
			});
			expect(git(ticket.lane.cwd, "rev-parse", "HEAD")).toBe(ticket.lane.head);
			expect(existsSync(ticket.file)).toBe(false);
			writeFileSync(ticket.file, JSON.stringify(ticket.lane));
		}

		writeFileSync(unlock, "");
		const readmissions: TrainTicket[][] = [];
		expect(
			await runTrain(f.repo, f.common, f.tickets, undefined, async (batch) => {
				readmissions.push(batch);
				return batch;
			}),
		).toBe(true);
		expect(readmissions).toEqual([f.tickets]);
		expect(f.gates()).toBe(1);
		expect(git(f.repo, "worktree", "list", "--porcelain")).toBe(worktrees);
		for (const [index, ticket] of f.tickets.entries()) {
			expect(readResult(ticket.result)?.code).toBe(0);
			expect(git(f.repo, "show", `origin/main:file-${index}`)).toBe(
				String(index),
			);
		}
	});

	test("a failure that names one lane's file pushes the other lanes first", async () => {
		const f = fixture(4);
		writeFileSync(join(f.root, "names"), "");
		amend(f.tickets[1]!, "red", "bad\n");
		expect(
			await runTrain(f.repo, f.common, f.tickets, {
				onFailure: () => "charged",
				onPass: () => {},
			}),
		).toBe(true);
		expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([
			0, 1, 0, 0,
		]);
		expect(f.gates()).toBe(3);
		expect(
			git(f.remote, "ls-tree", "--name-only", "main").split("\n"),
		).not.toContain("red");
	}, 120_000);

	test("one red lane fails individually while the others publish in order", async () => {
		const f = fixture(3);
		const failures: string[] = [];
		const timings: CandidateTiming[] = [];
		amend(f.tickets[1]!, "red", "bad\n");
		expect(
			await runTrain(f.repo, f.common, f.tickets, {
				onCandidate: (timing) => timings.push(timing),
				onFailure: (cwd, verdict) => {
					failures.push(`${cwd}:${verdict.kind}:${verdict.gate}`);
					return "charged";
				},
				onPass: () => {},
			}),
		).toBe(true);
		expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([0, 1, 0]);
		// A hook that names no kind is the change's failure, as before.
		expect(failures).toEqual([
			`${f.tickets[1]!.lane.cwd}:change:pre-push gates`,
		]);
		expect(readResult(f.tickets[1]!.result)!.message).toBe("charged");
		expect(f.gates()).toBe(4);
		expect(
			timings.map(({ lanes, passed, gates }) => ({
				tickets: lanes.map(({ ticket }) => ticket),
				passed,
				gates,
			})),
		).toEqual(
			[
				{ tickets: ["ticket-0", "ticket-1", "ticket-2"], passed: false },
				{ tickets: ["ticket-0"], passed: true },
				{ tickets: ["ticket-1"], passed: false },
				{ tickets: ["ticket-2"], passed: true },
			].map((candidate) => ({
				...candidate,
				gates: [{ name: "fixture gate", outcome: "checked", ms: 40 }],
			})),
		);
		expect(
			git(f.remote, "ls-tree", "--name-only", "main").split("\n"),
		).not.toContain("red");
	}, 120_000);

	test("a timeout without gate telemetry keeps the train queued to land", async () => {
		const f = fixture(2);
		const stall = join(f.root, "stall");
		writeFileSync(stall, "");
		const marker = join(f.root, "orphan");
		const wrapper = join(import.meta.dir, "push-timeout.py");
		writeFileSync(
			join(f.common, "hooks", "pre-push"),
			`#!/bin/sh
if test -f '${stall}'; then
  python3 '${wrapper}' 150 'Work authorization' sh -c "sleep 0.5; touch '${marker}'" 2>&1 |
    sed '/^pre-push-timing:/d' >&2
  exit 1
fi
`,
		);
		const [holder, peer] = f.tickets as [TrainTicket, TrainTicket];
		const queue = join(f.common, "push-queue");
		const results = join(f.common, "push-results");
		const peerName = `2-${process.pid}`;
		const peerTicket = join(queue, peerName);
		const peerResult = join(results, peerName);
		const session = "codex:train-test";
		mkdirSync(queue);
		writeFileSync(
			peerTicket,
			JSON.stringify({ ...peer.lane, agentSession: session }),
		);
		const log = join(f.root, "worker.log");
		const worker = Bun.spawn(
			[process.execPath, resolve(import.meta.dirname, "push-queue.ts")],
			{
				cwd: holder.lane.cwd,
				env: {
					...env,
					TEDIX_AGENT_SESSION: session,
					TEDIX_PUSH_QUEUE_SNAPSHOT: "fixture",
					TEDIX_PUSH_QUEUE_ARRIVAL: "1",
				},
				stdout: Bun.file(log),
				stderr: Bun.file(log),
				timeout: 45_000,
			},
		);
		try {
			const deadline = Date.now() + 30_000;
			while (
				Date.now() < deadline &&
				worker.exitCode === null &&
				!readFileSync(log, "utf8").includes(
					"keeping 2 candidate lane(s) queued",
				)
			)
				await Bun.sleep(50);
			expect(readFileSync(log, "utf8")).toContain(
				"keeping 2 candidate lane(s) queued",
			);
			expect(git(f.remote, "rev-parse", "main")).toBe(holder.lane.base);
			expect(existsSync(join(queue, `1-${worker.pid}`))).toBe(true);
			expect(existsSync(peerTicket)).toBe(true);
			expect(readResult(peerResult)).toBeNull();

			rmSync(stall);
			expect(await worker.exited, readFileSync(log, "utf8")).toBe(0);
			expect(readResult(peerResult)?.code).toBe(0);
			for (const index of [0, 1])
				expect(git(f.remote, "show", `main:file-${index}`)).toBe(String(index));
			expect(existsSync(peerTicket)).toBe(false);
			expect(existsSync(marker)).toBe(false);
		} finally {
			if (worker.exitCode === null) worker.kill();
			await worker.exited;
		}
	}, 50_000);

	test("a peer authorization outage leaves its ticket queued and lands ten healthy lanes", async () => {
		const f = fixture(11);
		const unavailable = f.tickets[5]!;
		const hook = join(f.common, "hooks", "pre-push");
		writeFileSync(
			hook,
			`#!/bin/sh
if test -f file-5; then
  sha="$(git log -1 --format=%H -- file-5)"
  echo "pre-push: authorization unavailable for $sha: Lane authorization socket unavailable (ECONNRESET)" >&2
  echo 'pre-push-verdict: {"kind":"infrastructure","gate":"Work authorization","timedOut":true}' >&2
  exit 1
fi
`,
		);
		expect(await runTrain(f.repo, f.common, f.tickets)).toBe(true);
		expect(readResult(unavailable.result)).toBeNull();
		expect(existsSync(unavailable.file)).toBe(true);
		expect(
			git(f.remote, "rev-list", "--count", `${unavailable.lane.base}..main`),
		).toBe("10");
		expect(
			git(f.remote, "ls-tree", "--name-only", "main").split("\n"),
		).not.toContain("file-5");
		for (const ticket of f.tickets.filter((ticket) => ticket !== unavailable)) {
			expect(readResult(ticket.result)?.code).toBe(0);
			expect(existsSync(ticket.file)).toBe(false);
		}
	}, 120_000);

	test("an expired hold keeps its tickets and the next train can finish a gate past its hold", async () => {
		const f = fixture(2);
		expect(
			await runTrain(
				f.repo,
				f.common,
				f.tickets,
				undefined,
				undefined,
				Date.now(),
			),
		).toBe(false);
		expect(git(f.remote, "rev-parse", "main")).toBe(f.tickets[0]!.lane.base);
		for (const ticket of f.tickets) {
			expect(readResult(ticket.result)).toBeNull();
			expect(existsSync(ticket.file)).toBe(true);
		}

		const deadline = Date.now() + 60_000;
		// Check the deadline the hook inherits without waiting out the hold.
		writeFileSync(
			join(f.common, "hooks/pre-push"),
			`#!/bin/sh\ntest "$TEDIX_PUSH_DEADLINE_MS" -gt ${deadline + 30_000}\n`,
			{ mode: 0o755 },
		);
		expect(
			await runTrain(
				f.repo,
				f.common,
				f.tickets,
				undefined,
				undefined,
				deadline,
			),
		).toBe(true);
		for (const [index, ticket] of f.tickets.entries()) {
			expect(readResult(ticket.result)?.code).toBe(0);
			expect(git(f.remote, "show", `main:file-${index}`)).toBe(String(index));
		}
	}, 45_000);

	test("a lane whose credential ended is dropped before the gates, a late one keeps its place", async () => {
		const f = fixture(4);
		for (const ticket of f.tickets.slice(1))
			ticket.lane.authSocket = `/tmp/${ticket.lane.head}.sock`;
		const [, ended, late] = f.tickets;
		const failures: string[] = [];
		const admitted = await admitTrainLanes(
			f.tickets,
			async (ticket) =>
				ticket === ended
					? {
							denied:
								'Tedix work get unavailable after 1 tries (last: "This lane\'s run has ended")',
						}
					: ticket === late
						? { late: true }
						: {},
			{
				onFailure: (cwd, verdict) => {
					failures.push(`${cwd}:${verdict.gate}`);
					return "charged";
				},
				onPass: () => {},
			},
		);
		expect(admitted).toEqual([f.tickets[0]!, f.tickets[3]!]);
		expect(failures).toEqual([`${ended!.lane.cwd}:Work authorization`]);
		expect(readResult(ended!.result)).toEqual({ code: 1, message: "charged" });
		expect(existsSync(ended!.file)).toBe(false);
		expect(readResult(late!.result)).toBeNull();
		expect(existsSync(late!.file)).toBe(true);
		expect(await runTrain(f.repo, f.common, admitted)).toBe(true);
		expect(f.gates()).toBe(1);
	}, 30_000);

	test("a lane whose run ends during a rejected candidate is dropped before the re-gate", async () => {
		const f = fixture(3);
		amend(f.tickets[1]!, "red", "bad\n");
		for (const ticket of f.tickets.slice(1))
			ticket.lane.authSocket = `/tmp/${ticket.lane.head}.sock`;
		const ended = f.tickets[2]!;
		const readmit = (batch: TrainTicket[]) =>
			admitTrainLanes(
				batch,
				async (ticket) =>
					ticket === ended ? { denied: "This lane's run has ended" } : {},
				undefined,
				f.tickets[0],
			);
		expect(
			await runTrain(f.repo, f.common, f.tickets, undefined, readmit),
		).toBe(true);
		expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([0, 1, 1]);
		expect(readResult(ended.result)!.message).toContain("run has ended");
		// The full candidate, then the holder and the red lane alone; never the ended lane.
		expect(f.gates()).toBe(3);
	}, 60_000);

	trainTest(
		"ranges retain selectors for a file reverted by another lane",
		2,
		(f) => {
			// Lane 2 descends from lane 1 and restores its file; the net diff hides it.
			git(f.tickets[1]!.lane.cwd, "reset", "--hard", f.tickets[0]!.lane.head);
			git(f.tickets[1]!.lane.cwd, "rm", "file-0");
			git(f.tickets[1]!.lane.cwd, "commit", "-m", "restore");
			f.tickets[1]!.lane.head = git(
				f.tickets[1]!.lane.cwd,
				"rev-parse",
				"HEAD",
			);
		},
		async (f) => {
			expect(await runTrain(f.repo, f.common, f.tickets)).toBe(true);
			const args = JSON.parse(
				readFileSync(join(f.root, "ranges"), "utf8").trim(),
			) as string[];
			const ranges = [];
			for (let i = 0; i < args.length; i += 4)
				ranges.push({ base: args[i + 1]!, head: args[i + 3]! });
			expect(selectPushRangeFiles(f.repo, ranges)).toContain("file-0");
		},
	);

	trainTest(
		"per-commit scans reject a secret even when a later lane removes it",
		3,
		(f) => {
			amend(f.tickets[0]!, "secret-marker", "blocked");
			const second = f.tickets[1]!;
			git(second.lane.cwd, "reset", "--hard", f.tickets[0]!.lane.head);
			git(second.lane.cwd, "rm", "secret-marker");
			git(second.lane.cwd, "commit", "-m", "remove marker");
			second.lane.head = git(second.lane.cwd, "rev-parse", "HEAD");
		},
		async (f) => {
			expect(await runTrain(f.repo, f.common, f.tickets)).toBe(true);
			expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([
				1, 1, 0,
			]);
			expect(
				git(f.remote, "ls-tree", "--name-only", "main").split("\n"),
			).not.toContain("file-0");
		},
	);

	trainTest(
		"a stale ticket does not reapply an upstream patch that was later reverted",
		2,
		(f) => {
			git(
				f.repo,
				"-c",
				"user.name=Upstream Test",
				"cherry-pick",
				f.tickets[0]!.lane.head,
			);
			git(f.repo, "revert", "--no-edit", "HEAD");
			git(f.repo, "push", "origin", "HEAD:main");
		},
		async (f) => {
			expect(await runTrain(f.repo, f.common, f.tickets)).toBe(true);
			const files = git(f.remote, "ls-tree", "--name-only", "main").split("\n");
			expect(files).not.toContain("file-0");
			expect(files).toContain("file-1");
			for (const ticket of f.tickets)
				expect(readResult(ticket.result)!.code).toBe(0);
		},
	);

	trainTest(
		"holder recovery after publication does not duplicate commits",
		2,
		() => {},
		async (f) => {
			await runTrain(f.repo, f.common, f.tickets);
			const published = git(f.remote, "rev-parse", "main");
			const accepted = f.tickets.map((ticket) => ({
				ticket,
				sha: readResult(ticket.result)!.sha!,
			}));
			for (const ticket of f.tickets) {
				rmSync(`${ticket.result}.json`);
				writeFileSync(ticket.file, JSON.stringify(ticket.lane));
			}
			writeFileSync(
				join(f.common, "push-train-recovery.json"),
				JSON.stringify({ head: published, accepted }),
			);
			recoverTrainResults(f.repo, f.common);
			expect(git(f.remote, "rev-parse", "main")).toBe(published);
			for (const { ticket, sha } of accepted)
				expect(readResult(ticket.result)).toMatchObject({ code: 0, sha });
			expect(f.gates()).toBe(1);
		},
	);
});

test("conditional automated pushes refuse a moved main before running a gate", () => {
	const f = fixture(1);
	const base = git(f.remote, "rev-parse", "main");
	const result = spawnSync(
		process.execPath,
		[
			resolve(import.meta.dirname, "push-queue.ts"),
			"--expect-main",
			"f".repeat(40),
		],
		{
			cwd: f.tickets[0]!.lane.cwd,
			env: { ...env, TEDIX_PUSH_QUEUE_SNAPSHOT: "fixture" },
			encoding: "utf8",
		},
	);
	expect(result.status).toBe(1);
	expect(result.stderr).toContain(
		"main is no longer at the commit this conditional push expected",
	);
	expect(git(f.remote, "rev-parse", "main")).toBe(base);
	expect(existsSync(join(f.root, "pushes"))).toBe(false);
});
