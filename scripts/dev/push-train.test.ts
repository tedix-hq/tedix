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
	cpSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import {
	admitTrainLanes,
	readResult,
	recoverTrainResults,
	runTrain,
} from "./push-train";
import { EDITOR_BUILDS, officeEditorGateName } from "./push-rebase";
import type { TrainTicket } from "./push-train-types";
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
		`import { existsSync } from "node:fs";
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
printf '%s\\n' "$TEDIX_PUSH_TRAIN_RANGES" >> '${root}/ranges'
test ! -f red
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

describe("push train with real repositories and hooks", () => {
	trainTest(
		"a lane whose only conflict is an editor build is handed back to rebuild it",
		3,
		({ tickets }) => {
			const shas = EDITOR_BUILDS[0]!;
			for (const ticket of tickets.slice(0, 2)) {
				mkdirSync(join(ticket.lane.cwd, dirname(shas)), { recursive: true });
				amend(ticket, shas, ticket.lane.branch!);
			}
		},
		async ({ repo, common, tickets }) => {
			await runTrain(repo, common, tickets);
			// An added file on both sides is not a rebuildable conflict.
			expect(readResult(tickets[1]!.result)?.code).toBe(1);
			expect(readResult(tickets[2]!.result)?.code).toBe(0);
		},
	);
	test("a lane whose editor build main also changed keeps its place outside trains", async () => {
		const f = fixture(2, (repo) => {
			mkdirSync(join(repo, dirname(EDITOR_BUILDS[0]!)), { recursive: true });
			writeFileSync(join(repo, EDITOR_BUILDS[0]!), "base\n");
		});
		for (const ticket of f.tickets)
			amend(ticket, EDITOR_BUILDS[0]!, `${ticket.lane.branch}\n`);
		await runTrain(f.repo, f.common, f.tickets);
		expect(readResult(f.tickets[0]!.result)?.code).toBe(0);
		expect(readResult(f.tickets[1]!.result)).toBeNull();
		expect(readFileSync(f.tickets[1]!.file, "utf8")).toBe("");
	}, 30_000);
	test("a stale editor gate hands only the affected lane back to its checkout", async () => {
		const f = fixture(2);
		const [stale, fresh] = f.tickets;
		const gate = officeEditorGateName("slides");
		writeFileSync(
			join(f.common, "hooks/pre-push"),
			`#!/bin/sh
if test -f file-0; then
  echo 'pre-push-verdict: {"kind":"change","gate":"${gate}"}' >&2
  exit 1
fi
`,
			{ mode: 0o755 },
		);
		await runTrain(f.repo, f.common, f.tickets);
		expect(readResult(fresh!.result)?.code).toBe(0);
		expect(readResult(stale!.result)).toBeNull();
		expect(readFileSync(stale!.file, "utf8")).toBe("");
		expect(git(stale!.lane.cwd, "rev-parse", "HEAD")).toBe(stale!.lane.head);
	}, 30_000);
	test("an initial reset deadline keeps the lanes queued and discards the partial worktree", async () => {
		const f = fixture(2, (repo) => {
			writeFileSync(join(repo, ".gitattributes"), "shared filter=stall\n");
		});
		const worktrees = git(f.repo, "worktree", "list", "--porcelain");
		const trains = join(f.repo, ".worktrees");
		mkdirSync(join(trains, "push-train-interrupted.removed"), {
			recursive: true,
		});
		const filterStarted = join(f.root, "filter-started");
		git(
			f.repo,
			"config",
			"filter.stall.smudge",
			`touch '${filterStarted}'; sleep 30; cat`,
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
		expect(existsSync(filterStarted)).toBe(true);
		expect(existsSync(join(f.root, "pushes"))).toBe(false);
		expect(git(f.repo, "worktree", "list", "--porcelain")).toBe(worktrees);
		for (const ticket of f.tickets) {
			expect(readResult(ticket.result)).toBeNull();
			expect(git(ticket.lane.cwd, "rev-parse", "HEAD")).toBe(ticket.lane.head);
			expect(existsSync(ticket.file)).toBe(true);
		}

		git(f.repo, "config", "--unset", "filter.stall.smudge");
		expect(await runTrain(f.repo, f.common, f.tickets)).toBe(true);
		expect(f.gates()).toBe(1);
		expect(git(f.repo, "worktree", "list", "--porcelain")).toBe(worktrees);
		// The files go in the background, after the queue has moved on.
		for (let i = 0; i < 100 && readdirSync(trains).length; i++)
			await Bun.sleep(50);
		expect(readdirSync(trains)).toEqual([]);
		for (const [index, ticket] of f.tickets.entries()) {
			expect(readResult(ticket.result)?.code).toBe(0);
			expect(git(f.repo, "show", `origin/main:file-${index}`)).toBe(
				String(index),
			);
		}
	}, 30_000);

	test("a gate naming an exact path pushes all unrelated lanes together", async () => {
		const f = fixture(4);
		for (const index of [1, 2])
			mkdirSync(join(f.tickets[index]!.lane.cwd, "app"));
		amend(f.tickets[0]!, "report.ts.map", "same basename\n");
		amend(f.tickets[1]!, "app/report.ts.map", "bad\n");
		amend(f.tickets[2]!, "app/report.ts", "shared prefix\n");
		writeFileSync(
			join(f.common, "hooks/pre-push"),
			`#!/bin/sh
cat >> '${f.root}/pushes'
if test -f app/report.ts.map; then
  echo 'app/report.ts.map:12: invalid report' >&2
  exit 1
fi
`,
		);
		expect(await runTrain(f.repo, f.common, f.tickets)).toBe(true);
		expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([
			0, 1, 0, 0,
		]);
		expect(f.gates()).toBe(3);
		expect(
			git(f.remote, "ls-tree", "-r", "--name-only", "main").split("\n"),
		).not.toContain("app/report.ts.map");
	}, 120_000);

	test("one red lane fails individually while the others publish in order", async () => {
		const f = fixture(3);
		const failures: string[] = [];
		const retryGroups: string[][] = [];
		amend(f.tickets[1]!, "red", "bad\n");
		expect(
			await runTrain(f.repo, f.common, f.tickets, {
				onSplit: (groups) => retryGroups.push(...groups),
				onFailure: (cwd, verdict) => {
					failures.push(`${cwd}:${verdict.kind}:${verdict.gate}`);
					return "charged";
				},
				onPass: () => {},
			}),
		).toBe(true);
		expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([0, 1, 0]);
		expect(retryGroups).toEqual([["ticket-0"], ["ticket-1"], ["ticket-2"]]);
		// A hook that names no kind is the change's failure, as before.
		expect(failures).toEqual([
			`${f.tickets[1]!.lane.cwd}:change:pre-push gates`,
		]);
		expect(
			git(
				f.remote,
				"log",
				"--reverse",
				"--format=%s",
				"main",
				"^" + f.tickets[0]!.lane.base,
			).split("\n"),
		).toEqual(["lane 0", "lane 2"]);
	}, 120_000);

	test("the queue reaches candidate gates without an extra checkout and retries a gate timeout", async () => {
		const f = fixture(2);
		const [holder, peer] = f.tickets as [TrainTicket, TrainTicket];
		writeFileSync(join(f.repo, "shared"), "fresh main\n");
		git(f.repo, "commit", "-am", "advance remote main");
		git(f.repo, "push", "origin", "main");
		const freshMain = git(f.remote, "rev-parse", "main");
		git(f.repo, "update-ref", "refs/remotes/origin/main", holder.lane.base);
		// An explicit checkout before candidate integration would stop the train.
		writeFileSync(
			join(f.common, "hooks/post-checkout"),
			"#!/bin/sh\nexit 1\n",
			{ mode: 0o755 },
		);
		const stall = join(f.root, "stall");
		writeFileSync(stall, "");
		const marker = join(f.root, "orphan");
		const wrapper = join(import.meta.dir, "push-timeout.py");
		const gateRuns = join(f.root, "gate-runs");
		writeFileSync(
			join(f.common, "hooks", "pre-push"),
			`#!/bin/sh
printf '%s\\n' "$PWD" >> '${gateRuns}'
test "$(cat shared)" = 'fresh main' || exit 1
if test -f '${stall}'; then
  python3 '${wrapper}' 150 'Work authorization' sh -c "sleep 0.5; touch '${marker}'" 2>&1 |
    sed '/^pre-push-timing:/d' >&2
  exit 1
fi
`,
		);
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
			expect(Date.now()).toBeLessThan(deadline);
			expect(git(f.remote, "rev-parse", "main")).toBe(freshMain);
			expect(existsSync(join(queue, `1-${worker.pid}`))).toBe(true);
			expect(existsSync(peerTicket)).toBe(true);
			expect(readResult(peerResult)).toBeNull();

			rmSync(stall);
			expect(await worker.exited, readFileSync(log, "utf8")).toBe(0);
			expect(readFileSync(gateRuns, "utf8").trim().split("\n")).toHaveLength(2);
			expect(git(f.remote, "rev-list", "--count", `${freshMain}..main`)).toBe(
				"2",
			);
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

	test("a candidate gate has time to finish past the queue hold", async () => {
		const f = fixture(2);
		const deadline = Date.now() + 60_000;
		// Check the deadline the hook inherits without waiting out the hold.
		writeFileSync(
			join(f.common, "hooks/pre-push"),
			`#!/bin/sh\ntest "$TEDIX_PUSH_DEADLINE_MS" -gt ${deadline}\n`,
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
			for (const { ticket, sha } of accepted) {
				expect(readResult(ticket.result)).toMatchObject({ code: 0, sha });
				expect(existsSync(ticket.file)).toBe(false);
			}
		},
	);

	test("an unlanded journal goes once its waiting processes have exited", () => {
		const f = fixture(1);
		const exited = spawnSync("true").pid;
		const journal = (pid: number) => {
			const file = join(f.common, `push-train-${pid}.json`);
			const ticket = { ...f.tickets[0]!, file: join(f.root, `1-${pid}`) };
			writeFileSync(
				file,
				JSON.stringify({
					head: ticket.lane.head,
					accepted: [{ ticket, sha: ticket.lane.head }],
				}),
			);
			return file;
		};
		const waiting = journal(process.pid);
		const abandoned = journal(exited);
		recoverTrainResults(f.repo, f.common);
		expect(existsSync(waiting)).toBe(true);
		expect(existsSync(abandoned)).toBe(false);
	});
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
	expect(git(f.remote, "rev-parse", "main")).toBe(base);
	expect(existsSync(join(f.root, "pushes"))).toBe(false);
});

describe("a single-lane push whose git step times out", () => {
	/** Runs the real queue with a shorter Git limit and no pause between holds. */
	const push = (f: TrainFixture, gitTimeoutMs: number, path = env.PATH) => {
		const queue = join(f.root, "queue");
		for (const dir of ["dev", "ci", "oss"])
			cpSync(resolve(import.meta.dirname, "..", dir), join(queue, dir), {
				recursive: true,
			});
		for (const [file, from, to] of [
			[
				"push-timeout.ts",
				"GIT_TIMEOUT_MS = 20_000",
				`GIT_TIMEOUT_MS = ${gitTimeoutMs}`,
			],
			["push-queue.ts", "REQUEUE_PAUSE_MS = 5000", "REQUEUE_PAUSE_MS = 0"],
		] as const) {
			const source = readFileSync(join(queue, "dev", file), "utf8");
			expect(source).toContain(from);
			writeFileSync(join(queue, "dev", file), source.replace(from, to));
		}
		return spawnSync(process.execPath, [join(queue, "dev/push-queue.ts")], {
			cwd: f.tickets[0]!.lane.cwd,
			env: { ...env, PATH: path, TEDIX_PUSH_QUEUE_SNAPSHOT: "fixture" },
			encoding: "utf8",
		});
	};

	test("a fetch that never answers is retried five times, then refused", () => {
		const f = fixture(1);
		const base = git(f.remote, "rev-parse", "main");
		const bin = join(f.root, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "git"),
			`#!/bin/sh
stall_fetch() {
  while [ "$1" = -c ]; do shift 2; done
  if [ "$1" = fetch ]; then echo x >> '${f.root}/fetches'; exec sleep 60; fi
}
stall_fetch "$@"
PATH='${env.PATH}' exec git "$@"
`,
			{ mode: 0o755 },
		);
		const result = push(f, 1000, `${bin}:${env.PATH}`);
		expect(result.status).toBe(1);
		expect(result.stdout.match(/git fetch timed out \(retry/g)).toHaveLength(5);
		expect(result.stderr).toContain(
			"Push refused: git fetch timed out on the last of 6 tries",
		);
		expect(readFileSync(join(f.root, "fetches"), "utf8")).toBe("x\n".repeat(6));
		expect(git(f.remote, "rev-parse", "main")).toBe(base);
		expect(readdirSync(join(f.common, "push-queue"))).toEqual([]);
	}, 60_000);

	test("a rebase killed halfway through its checkout lands on the retry", () => {
		const f = fixture(1);
		const { cwd } = f.tickets[0]!.lane;
		const hang = join(f.root, "hang");
		// Main adds a file before the one whose checkout hangs, so the killed
		// rebase leaves both an index lock and a file the retry must replace.
		git(
			f.repo,
			"config",
			"filter.hang.smudge",
			`sh -c 'if rm "${hang}" 2>/dev/null; then sleep 60; fi; cat'`,
		);
		writeFileSync(join(f.repo, ".gitattributes"), "z-slow filter=hang\n");
		writeFileSync(join(f.repo, "a-new"), "from main\n");
		writeFileSync(join(f.repo, "z-slow"), "slow\n");
		git(f.repo, "add", ".");
		git(f.repo, "commit", "-m", "main advanced");
		git(f.repo, "push", "origin", "main");
		writeFileSync(join(cwd, "notes"), "untracked\n");
		writeFileSync(hang, "");
		const result = push(f, 5000);
		expect(result.stdout).toContain("git rebase timed out (retry 1/5)");
		expect(result.status).toBe(0);
		expect(git(f.remote, "show", "main:file-0")).toBe("0");
		expect(git(f.remote, "show", "main:a-new")).toBe("from main");
		expect(git(cwd, "status", "--porcelain")).toBe("?? notes");
	}, 60_000);
});
