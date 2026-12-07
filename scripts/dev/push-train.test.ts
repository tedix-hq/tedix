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
	copyFileSync,
	existsSync,
	mkdtempSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { detachedGitEnv } from "../oss/git-env";
import {
	finishLane,
	readResult,
	recoverTrainResults,
	runTrain,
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
if test -f red; then exit 1; fi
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

function missingPreflightDependency(f: ReturnType<typeof fixture>) {
	writeFileSync(
		join(f.root, "preflight-gates.mjs"),
		'import "./preflight-helper.mjs";',
	);
	writeFileSync(
		join(f.root, "preflight-helper.mjs"),
		'import "tedix-missing-preflight-test-dependency";',
	);
	writeFileSync(
		join(f.common, "hooks/pre-push"),
		`#!/bin/sh\n"${process.execPath}" "${join(f.root, "preflight-gates.mjs")}"\n`,
	);
}

function trainTest(
	name: string,
	count: number,
	setup: (fixture: TrainFixture) => void,
	run: (fixture: TrainFixture) => void | Promise<void>,
	timeout = 5_000,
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
	describe("batched reference", () => {
		let f: ReturnType<typeof fixture>;
		beforeAll(() => {
			f = fixture(6);
		});
		test("six green lanes use one gate and retain each lane's trailers and SHA", () => {
			const before = performance.now();
			expect(runTrain(f.repo, f.common, f.tickets)).toBe(true);
			const elapsed = performance.now() - before;
			expect(f.gates()).toBe(1);
			const checkouts = readFileSync(join(f.root, "checkouts"), "utf8")
				.trim()
				.split("\n");
			expect(checkouts.every((path) => !path.includes("/.git/"))).toBe(true);
			for (const [i, ticket] of f.tickets.entries()) {
				const result = readResult(ticket.result)!;
				expect(result.code).toBe(0);
				expect(git(f.repo, "show", "-s", "--format=%B", result.sha!)).toContain(
					`Work-Item: work-${i}\nAgent-Session: session-${i}`,
				);
				expect(finishLane(ticket.lane, result, false)).toBe(0);
				expect(git(ticket.lane.cwd, "rev-parse", "HEAD")).toBe(result.sha!);
			}
			expect(git(f.remote, "rev-parse", "main")).toBe(
				readResult(f.tickets[5]!.result)!.sha!,
			);
			expect(git(f.repo, "worktree", "list")).not.toContain(
				"/.worktrees/push-train-",
			);
			console.log(`six-lane batch fixture: ${elapsed.toFixed(0)}ms (1 gate)`);
		}, 20000);
	});
	describe("serial reference", () => {
		let serial: ReturnType<typeof fixture>;
		beforeAll(() => {
			serial = fixture(6);
		});
		test("six serial lanes retain six gate invocations", () => {
			const serialStart = performance.now();
			for (const ticket of serial.tickets)
				runTrain(serial.repo, serial.common, [ticket]);
			const serialElapsed = performance.now() - serialStart;
			expect(serial.gates()).toBe(6);
			console.log(
				`six-lane serial fixture: ${serialElapsed.toFixed(0)}ms (6 gates)`,
			);
		}, 20000);
	});

	test("one red lane fails individually while the others publish in order", () => {
		const f = fixture(3);
		const failures: string[] = [];
		amend(f.tickets[1]!, "red", "bad\n");
		expect(
			runTrain(f.repo, f.common, f.tickets, {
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
			git(f.remote, "ls-tree", "--name-only", "main").split("\n"),
		).not.toContain("red");
	}, 20_000);

	trainTest(
		"a conflicting lane is left out; the rest publish under one gate",
		3,
		(f) => {
			amend(f.tickets[0]!, "shared", "first\n");
			amend(f.tickets[1]!, "shared", "second\n");
		},
		(f) => {
			expect(runTrain(f.repo, f.common, f.tickets)).toBe(true);
			expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([
				0, 1, 0,
			]);
			expect(readResult(f.tickets[1]!.result)!.message).toContain("conflicts");
			expect(git(f.remote, "show", "main:shared")).toBe("first");
			// Retried alone, it conflicts again before reaching the hook.
			expect(f.gates()).toBe(1);
		},
	);

	trainTest(
		"a red lane in a large train is found by halving, not lane by lane",
		8,
		(f) => amend(f.tickets[5]!, "red", "bad\n"),
		(f) => {
			expect(runTrain(f.repo, f.common, f.tickets)).toBe(true);
			expect(f.tickets.map((t) => readResult(t.result)!.code)).toEqual([
				0, 0, 0, 0, 0, 1, 0, 0,
			]);
			// 0-7 red; 0-3 green; 4-7 red; 4-5 red: 4 green, 5 red; 6-7 green.
			// Lane by lane after the first rejection this was 1 + 8 = 9.
			expect(f.gates()).toBe(7);
			const files = git(f.remote, "ls-tree", "--name-only", "main").split("\n");
			expect(files).not.toContain("red");
			for (const i of [0, 1, 2, 3, 4, 6, 7])
				expect(files).toContain(`file-${i}`);
		},
		20_000,
	);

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
		(f) => {
			expect(runTrain(f.repo, f.common, f.tickets)).toBe(true);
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
		(f) => {
			expect(runTrain(f.repo, f.common, f.tickets)).toBe(true);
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
		(f) => {
			expect(runTrain(f.repo, f.common, f.tickets)).toBe(true);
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
		(f) => {
			runTrain(f.repo, f.common, f.tickets);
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

	trainTest(
		"changed checkouts are preserved when consuming a successful receipt",
		2,
		() => {},
		(f) => {
			runTrain(f.repo, f.common, f.tickets);
			const ticket = f.tickets[1]!;
			writeFileSync(join(ticket.lane.cwd, "new-work"), "keep");
			finishLane(ticket.lane, readResult(ticket.result)!, false);
			expect(git(ticket.lane.cwd, "rev-parse", "HEAD")).toBe(ticket.lane.head);
			expect(readFileSync(join(ticket.lane.cwd, "new-work"), "utf8")).toBe(
				"keep",
			);
		},
	);

	trainTest(
		"dry runs gate once without updating remote or checkout",
		2,
		(f) => {
			for (const ticket of f.tickets) ticket.lane.dryRun = true;
		},
		(f) => {
			const base = git(f.remote, "rev-parse", "main");
			expect(runTrain(f.repo, f.common, f.tickets)).toBe(false);
			expect(f.gates()).toBe(1);
			expect(git(f.remote, "rev-parse", "main")).toBe(base);
			for (const ticket of f.tickets) {
				expect(readResult(ticket.result)!.code).toBe(0);
				expect(readResult(ticket.result)!.sha).toBeUndefined();
			}
		},
	);

	for (const dies of [false, true]) {
		trainTest(
			`queued processes receive individual statuses (process dies: ${dies})`,
			3,
			(f) => {
				if (!dies) amend(f.tickets[1]!, "red", "bad\n");
				// Hold the machine lock until every real process has queued its snapshot.
				const lock = join(f.common, "push-queue.lock");
				writeFileSync(
					lock,
					JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
				);
				writeFileSync(join(f.common, "worktree-gc.stamp"), "test");
				const bin = join(f.root, "bin");
				mkdirSync(bin);
				writeFileSync(join(bin, "gh"), "#!/bin/sh\nexit 0\n");
				chmodSync(join(bin, "gh"), 0o755);
			},
			async (f) => {
				const lock = join(f.common, "push-queue.lock");
				const bin = join(f.root, "bin");
				const processes = [];
				try {
					for (const ticket of f.tickets) {
						(processes.push(
							Bun.spawn(
								[
									process.execPath,
									resolve(import.meta.dirname, "push-queue.ts"),
								],
								{
									cwd: ticket.lane.cwd,
									env: {
										...env,
										PATH: `${bin}:${env.PATH}`,
										TEDIX_PUSH_QUEUE_SNAPSHOT: "fixture",
									},
									stdout: "pipe",
									stderr: "pipe",
								},
							),
						),
							await Bun.sleep(30));
					}
					const queue = join(f.common, "push-queue");
					const deadline = Date.now() + 10000;
					while (
						(!existsSync(queue) || readdirSync(queue).length < 3) &&
						Date.now() < deadline
					)
						await Bun.sleep(20);
					expect(readdirSync(queue).length).toBe(3);
					if (dies)
						writeFileSync(join(f.root, "kill"), String(processes[1]!.pid));
					rmSync(lock);
					const codes = await Promise.all(processes.map((p) => p.exited));
					expect(codes[0]).toBe(0);
					expect(codes[1]).not.toBe(0);
					expect(codes[2]).toBe(0);
					const outputs = await Promise.all(
						processes.map((p) => new Response(p.stdout).text()),
					);
					expect(outputs[0]).toContain("pushed SHA");
					expect(outputs[2]).toContain("pushed SHA");
					expect(f.gates()).toBe(dies ? 1 : 4);
					expect(
						git(f.remote, "ls-tree", "--name-only", "main")
							.split("\n")
							.includes("file-1"),
					).toBe(dies);
				} finally {
					for (const p of processes) p.kill();
				}
			},
			20_000,
		);
	}
});

test("failed pushes report the current gate and a corrected stack can push without an override", () => {
	const f = fixture(1);
	const hook = join(f.common, "hooks/pre-push");
	missingPreflightDependency(f);
	const run = () =>
		spawnSync(
			process.execPath,
			[resolve(import.meta.dirname, "push-queue.ts")],
			{
				cwd: f.tickets[0]!.lane.cwd,
				env: {
					...env,
					TEDIX_PUSH_QUEUE_SNAPSHOT: "fixture",
					TEDIX_DEVIN_HEADLESS: "1",
					TEDIX_WORK_ID: "fixture-work",
				},
				encoding: "utf8",
			},
		);
	for (let i = 0; i < 3; i++) {
		const result = run();
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("could not load their dependencies");
	}
	expect(existsSync(join(f.common, "push-queue-retries.jsonl"))).toBe(false);
	writeFileSync(
		hook,
		"#!/bin/sh\necho 'pre-push: type-check (1/1)' >&2\necho '✗ type-check (1s)' >&2\nexit 1\n",
	);
	const failed = 'the pre-push gate "type-check" failed on this change';
	expect(run().stderr).toContain(failed);
	expect(run().stderr).toContain(failed);
	expect(run().stderr).toContain(failed);
	writeFileSync(hook, "#!/bin/sh\nexit 0\n");
	expect(run().status).toBe(0);
	expect(git(f.remote, "rev-parse", "main")).toBe(
		git(f.tickets[0]!.lane.cwd, "rev-parse", "HEAD"),
	);
}, 20_000);

/** A hook that fails the way the gate runner reports one kind of failure. */
function verdictHook(f: TrainFixture, kind: string, gate: string) {
	writeFileSync(
		join(f.common, "hooks/pre-push"),
		`#!/bin/sh\ncat >> '${f.root}/pushes'\necho '✗ ${gate} (4m02s)' >&2\necho 'pre-push-verdict: ${JSON.stringify({ kind, gate })}' >&2\nexit 1\n`,
	);
}
function pushAlone(f: TrainFixture, ...args: string[]) {
	return spawnSync(
		process.execPath,
		[resolve(import.meta.dirname, "push-queue.ts"), ...args],
		{
			cwd: f.tickets[0]!.lane.cwd,
			env: {
				...env,
				TEDIX_PUSH_QUEUE_SNAPSHOT: "fixture",
				TEDIX_DEVIN_HEADLESS: "1",
				TEDIX_WORK_ID: "fixture-work",
			},
			encoding: "utf8",
		},
	);
}
const lastLine = (text: string) => text.trim().split("\n").at(-1)!;

function raceNextFetch(f: TrainFixture) {
	const publisher = join(f.root, "publisher");
	git(f.root, "clone", "-b", "main", f.remote, publisher);
	git(publisher, "commit", "--allow-empty", "-m", "intermediate");
	git(publisher, "push", "origin", "HEAD:intermediate");
	// Make the intermediate commit available locally without advancing origin/main.
	git(f.repo, "fetch", f.remote, "intermediate");
	git(publisher, "commit", "--allow-empty", "-m", "new main");
	git(publisher, "push", "origin", "main");
	const hook = join(f.root, "pack-hook");
	writeFileSync(
		hook,
		`#!/bin/sh
if ! test -f '${f.root}/raced'; then
  env -u GIT_DIR git -C '${f.repo}' fetch --quiet '${f.remote}' intermediate:refs/remotes/origin/main || exit 1
  touch '${f.root}/raced'
fi
exec "$@"
`,
		{ mode: 0o755 },
	);
	const uploadPack = join(f.root, "upload-pack");
	writeFileSync(
		uploadPack,
		`#!/bin/sh
exec git -c uploadpack.packObjectsHook='${hook}' upload-pack "$@"
`,
		{ mode: 0o755 },
	);
	git(f.repo, "config", "remote.origin.uploadpack", uploadPack);
}

const collision =
	/cannot lock ref 'refs\/remotes\/origin\/main': is at \w+ but expected \w+/;

test("a sibling fetch moving origin/main during transfer still reaches pre-push", () => {
	const f = fixture(1);
	raceNextFetch(f);
	const result = pushAlone(f);
	expect(existsSync(join(f.root, "raced"))).toBe(true);
	expect(result.stderr).toMatch(collision);
	expect(result.status, result.stderr).toBe(0);
	expect(f.gates()).toBe(1);
	expect(git(f.remote, "rev-parse", "main")).toBe(
		git(f.tickets[0]!.lane.cwd, "rev-parse", "HEAD"),
	);
});

test("two ordinary pushes recover a shared ref collision in the train fetch", async () => {
	const f = fixture(2, (repo) => {
		writeFileSync(
			join(repo, "package.json"),
			JSON.stringify({ scripts: { push: "bun scripts/dev/push-queue.ts" } }),
		);
		for (const path of [
			"dev/push-queue.ts",
			"dev/push-bootstrap.ts",
			"dev/push-fetch.ts",
			"dev/push-train.ts",
			"dev/push-gate-failure.ts",
			"ci/push-range-selection.mjs",
			"oss/git-env.ts",
		]) {
			const target = join(repo, "scripts", path);
			mkdirSync(dirname(target), { recursive: true });
			copyFileSync(resolve(import.meta.dirname, "..", path), target);
		}
	});
	const lock = join(f.common, "push-queue.lock");
	const queue = join(f.common, "push-queue");
	writeFileSync(
		lock,
		JSON.stringify({ pid: process.pid, startedAt: Date.now() }),
	);
	writeFileSync(join(f.common, "worktree-gc.stamp"), "test");
	const trace = join(f.root, "git-trace");
	const queueEnv: NodeJS.ProcessEnv = { ...env, GIT_TRACE2_EVENT: trace };
	delete queueEnv.TEDIX_PUSH_QUEUE_SNAPSHOT;
	const processes = f.tickets.map(({ lane }) =>
		Bun.spawn([process.execPath, "run", "push"], {
			cwd: lane.cwd,
			env: queueEnv,
			signal: AbortSignal.timeout(12_000),
			stdout: "pipe",
			stderr: "pipe",
		}),
	);
	const output = processes.map(async (p) => ({
		stdout: await new Response(p.stdout).text(),
		stderr: await new Response(p.stderr).text(),
		code: await p.exited,
	}));
	try {
		// Both callers bootstrap from main before the collision is armed.
		const deadline = Date.now() + 5000;
		while (
			(!existsSync(queue) || readdirSync(queue).length < 2) &&
			Date.now() < deadline
		)
			await Bun.sleep(20);
		expect(readdirSync(queue).length).toBe(2);
		raceNextFetch(f);
		rmSync(lock);
		const receipts = await Promise.all(output);
		expect(receipts.map((r) => r.stdout).join("\n")).toContain(
			"forming train of 2 lanes",
		);
		expect(readFileSync(trace, "utf8")).toMatch(collision);
		expect(
			receipts.map((r) => r.code),
			JSON.stringify(receipts),
		).toEqual([0, 0]);
		expect(f.gates()).toBe(1);
		const files = git(f.remote, "ls-tree", "--name-only", "main").split("\n");
		expect(files).toContain("file-0");
		expect(files).toContain("file-1");
	} finally {
		for (const p of processes) p.kill();
		await Promise.allSettled(output);
	}
}, 15_000);

test("a hard fetch error stops before pre-push", () => {
	const f = fixture(1);
	git(f.repo, "remote", "set-url", "origin", join(f.root, "missing.git"));
	const result = pushAlone(f);
	expect(result.status).toBe(1);
	expect(result.stderr).toContain("does not appear to be a git repository");
	expect(existsSync(join(f.root, "pushes"))).toBe(false);
});

test("a train hard fetch error rejects both lanes before pre-push", () => {
	const f = fixture(2);
	git(f.repo, "remote", "set-url", "origin", join(f.root, "missing.git"));
	expect(runTrain(f.repo, f.common, f.tickets)).toBe(false);
	for (const ticket of f.tickets)
		expect(readResult(ticket.result)).toMatchObject({
			code: 1,
			message: expect.stringContaining("origin/main could not be fetched"),
		});
	expect(existsSync(join(f.root, "pushes"))).toBe(false);
});

test("conditional push still refuses an expected-main mismatch after the ref retry", () => {
	const f = fixture(1);
	const oldMain = git(f.remote, "rev-parse", "main");
	raceNextFetch(f);
	const newMain = git(f.remote, "rev-parse", "main");
	const result = pushAlone(f, "--expect-main", oldMain);
	expect(result.stderr).toMatch(collision);
	expect(result.status).toBe(1);
	expect(lastLine(result.stderr)).toContain(
		"no longer at the commit this conditional push expected",
	);
	expect(existsSync(join(f.root, "pushes"))).toBe(false);
	expect(git(f.remote, "rev-parse", "main")).toBe(newMain);
});

test("past timeouts and assertion failures never replace the current gate verdict", () => {
	const f = fixture(1);
	verdictHook(f, "infrastructure", "procedure parity API registries");
	const base = git(f.remote, "rev-parse", "main");
	// Cross the former infrastructure limit; every run still reports its gate.
	for (let i = 0; i < 7; i++) {
		const result = pushAlone(f);
		expect(result.status).toBe(1);
		expect(lastLine(result.stderr)).toBe(
			'Push refused: the pre-push gate "procedure parity API registries" timed out or hit a machine error instead of failing an assertion, so the change is not blamed; run bun run push again.',
		);
	}
	expect(git(f.remote, "rev-parse", "main")).toBe(base);
	// Assertion failures also keep reporting their current verdict.
	const g = fixture(1);
	verdictHook(g, "infrastructure", "tests (apps/api)");
	expect(pushAlone(g).status).toBe(1);
	verdictHook(g, "change", "type-check apps/os");
	for (let i = 0; i < 3; i++)
		expect(lastLine(pushAlone(g).stderr)).toContain(
			'"type-check apps/os" failed on this change',
		);
}, 60_000);

test("a gate that origin/main fails too blocks the push and is never charged", () => {
	const f = fixture(1);
	verdictHook(f, "main", "type-check apps/os");
	const base = git(f.remote, "rev-parse", "main");
	for (let i = 0; i < 4; i++) {
		const result = pushAlone(f);
		expect(result.status).toBe(1);
		expect(lastLine(result.stderr)).toBe(
			'Push refused: origin/main itself fails the pre-push gate "type-check apps/os", so this change is not the cause and is not charged; wait for main to be fixed, then run bun run push again.',
		);
	}
	expect(existsSync(join(f.common, "push-queue-retries.jsonl"))).toBe(false);
	expect(git(f.remote, "rev-parse", "main")).toBe(base);
}, 30_000);

test("a train rejected because main is red charges no lane and is not split", () => {
	const f = fixture(3);
	verdictHook(f, "main", "type-check apps/os");
	const charged: string[] = [];
	expect(
		runTrain(f.repo, f.common, f.tickets, {
			onFailure: (cwd, verdict) => {
				charged.push(`${cwd}:${verdict.kind}`);
				return "charged";
			},
			onPass: () => {
				throw new Error("A red main cannot pass");
			},
		}),
	).toBe(false);
	expect(charged).toEqual([]);
	expect(f.gates()).toBe(1);
	for (const ticket of f.tickets)
		expect(readResult(ticket.result)).toEqual({
			code: 1,
			message:
				'Push refused: origin/main itself fails the pre-push gate "type-check apps/os", so this change is not the cause and is not charged; wait for main to be fixed, then run bun run push again.',
		});
}, 20_000);

test("startup dependency crashes do not charge train lanes or split the batch", () => {
	const f = fixture(3);
	missingPreflightDependency(f);
	const failures: string[] = [];
	expect(
		runTrain(f.repo, f.common, f.tickets, {
			onFailure: (cwd) => {
				failures.push(cwd);
				return "charged";
			},
			onPass: () => {
				throw new Error("A startup crash cannot pass");
			},
		}),
	).toBe(false);
	expect(failures).toEqual([]);
	for (const ticket of f.tickets) {
		expect(readResult(ticket.result)).toMatchObject({ code: 1 });
		expect(readResult(ticket.result)!.message).toContain(
			"could not load their dependencies",
		);
	}
}, 20_000);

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
