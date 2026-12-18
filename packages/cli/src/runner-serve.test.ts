import { recordRouteResult } from "./lane-route-health";
import { describe, expect, it, spyOn } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmdirSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { serveWork } from "./runner-serve";
import { tickTakeoverHost } from "./runner-tick";
import { takeOverRetainedRuns } from "./tick-takeover";
import { WorkRunner } from "./work-runner";
import { followUpRefusal } from "./run-steering";
import { defaultDeps } from "./runner-deps";
import { checkoutRepository, mainWorkCommits } from "./lane-landing";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import {
	provisionLaneWorktree,
	refreshRetainedLaneWorktree,
} from "./lane-worktree";
import type { DispatchItem } from "./lane-dispatch-projection";
import { runnerKey, writeRunnerDuty } from "./supervise-runner-records";
import {
	runnerDutyFromServeOptions,
	runnerServeArgs,
} from "./supervise-runner-process";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runners";
import { dispatchRequestsDirectory } from "./lane-dispatch-wake";
import { dispatcherRestartSignal } from "./dispatcher-health-source";
import { CliReadError } from "./hooks/hook-io";
import { beginFileLock } from "./local-file-lock";
import { tryRunFolderLock } from "./lane-run-guard";
import { refusalSentence } from "../../../scripts/dev/push-gate-failure";
import {
	completedResult,
	dirs,
	fixture,
	gitFixture,
	item,
	options,
	readReceipt,
	receiptFile,
	runTurn,
	saveReceipt,
	until,
} from "./runner-serve.test-support";

function requestsCompletion(event: {
	verb: string;
	input?: Record<string, unknown>;
}) {
	return (
		event.verb === "complete" ||
		(event.verb === "settle" && !!event.input?.complete)
	);
}

it.each([
	{
		executor: "codex",
		contents: '{"version":2,"rules":null}',
		issue: "version:",
	},
	{ executor: "any-local", contents: "{\ninvalid JSON", issue: /JSON/ },
	{ executor: "local-example", contents: undefined, issue: "ENOENT" },
])(
	"names the invalid routing file in a single line for $executor",
	({ executor, contents, issue }) => {
		const directory = mkdtempSync(join(tmpdir(), "lane-bad-routing-"));
		dirs.push(directory);
		const path = join(directory, "bad routing.json");
		if (contents !== undefined) writeFileSync(path, contents);
		const result = Bun.spawnSync(
			[
				process.execPath,
				join(import.meta.dir, "index.ts"),
				"--organization",
				"org_example",
				"--workspace",
				"connect",
				"lane",
				"serve",
				"--executor",
				executor,
				"--routing-config",
				path,
				"--once",
			],
			{ env: { ...process.env, TEDIX_CONFIG_DIR: directory }, timeout: 25_000 },
		);
		expect(result.exitCode).toBe(1);
		expect(result.stdout.toString()).toBe("");
		const lines = result.stderr.toString().trimEnd().split(/\r?\n/);
		expect(lines).toHaveLength(1);
		expect(lines[0]).toStartWith(`Routing file ${path} is not valid: `);
		expect(lines[0]).toMatch(issue);
	},
	30_000,
);

it("waits for the predecessor to drain before taking over the dispatcher lock", async () => {
	const directory = mkdtempSync(join(tmpdir(), "lane-handoff-"));
	dirs.push(directory);
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = directory;
	const lockDirectory = join(
		directory,
		"dispatchers",
		runnerKey({
			organization: "org_acme",
			workspace: "acme",
			executor: "codex",
		}),
		"lock",
	);
	const predecessor = beginFileLock(lockDirectory);
	const tick = spyOn(WorkRunner.prototype, "tick").mockResolvedValue();
	const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
	let polls = 0;
	const schedule = globalThis.setTimeout;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
		...args: Parameters<typeof setTimeout>
	) => {
		if (args[1] === 250) {
			polls++;
			args[1] = 1;
		}
		return schedule(...args);
	}) as typeof setTimeout);
	const signals = [
		process.listenerCount("SIGTERM"),
		process.listenerCount("SIGINT"),
	] as const;
	const running = serveWork([
		"--executor",
		"codex",
		"--once",
		...options.scope,
	]);
	try {
		await until(() => polls >= 3);
		expect(tick).not.toHaveBeenCalled();
		expect(stderr.mock.calls).toHaveLength(1);
		expect(readdirSync(lockDirectory)).toHaveLength(2);
		predecessor.release();
		expect(await running).toBe(0);
		expect(tick).toHaveBeenCalledTimes(1);
		expect(readdirSync(lockDirectory)).toEqual([]);
	} finally {
		predecessor.release();
		await running.catch(() => {});
		tick.mockRestore();
		stderr.mockRestore();
		timer.mockRestore();
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
		expect(process.listenerCount("SIGTERM")).toBe(signals[0]);
		expect(process.listenerCount("SIGINT")).toBe(signals[1]);
	}
});

it.each([
	["codex", "update"],
	["claude-code", "restart"],
] as const)(
	"pauses queued and direct pickup until %s settles or the deadline passes on %s",
	async (executor, action) => {
		await using f = fixture({ executor, autoCleanup: false });
		f.control.checkpointNative = executor === "codex";
		f.control.uniqueAttempts = true;
		const previous = process.env.TEDIX_CONFIG_DIR;
		process.env.TEDIX_CONFIG_DIR = f.dir;
		const duty = runnerDutyFromServeOptions(f.config);
		const directory = join(f.dir, "dispatchers", runnerKey(duty));
		const delay = spyOn(
			WorkRunner.prototype,
			"nextTickDelayMs",
		).mockReturnValue(5);
		const throughput = spyOn(
			WorkRunner.prototype,
			"reportThroughput",
		).mockImplementation(() => {});
		let elapsed = 0;
		const clock = spyOn(performance, "now").mockImplementation(() => elapsed);
		const resumeUpdateCheck = Promise.withResolvers<void>();
		const originalDrain = WorkRunner.prototype.drain;
		const drain = spyOn(WorkRunner.prototype, "drain").mockImplementation(
			function (this: WorkRunner, deadline) {
				// Let the fixture exits finish once the serve loop has chosen to restart.
				for (const release of f.releases) release();
				return originalDrain.call(this, deadline);
			},
		);
		let updateChecks = 0;
		let exited = false;
		writeRunnerDuty(process.env, duty);
		const running = serveWork(
			[...runnerServeArgs(duty).slice(6), ...options.scope],
			async () => {
				if (!f.releases.length && !elapsed) return;
				if (++updateChecks === 1) {
					f.items.push({ ...item(2), metadata: { executor } });
					if (action === "restart") {
						const signal = dispatcherRestartSignal(directory, process.pid);
						expect(signal).toBe("SIGUSR2");
						process.emit(signal, signal);
						return;
					}
					return "999.0.0";
				}
				if (updateChecks === 2) await resumeUpdateCheck.promise;
				return action === "update" ? "999.0.1" : undefined;
			},
			f.deps,
		).finally(() => {
			exited = true;
		});
		const starts = () =>
			f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			);
		try {
			await until(() => updateChecks === 2);
			expect(exited).toBe(false);
			const log = join(directory, "dispatcher.log");
			expect(readFileSync(log, "utf8")).toContain(
				action === "update"
					? '"event":"cli-update-wait"'
					: '"event":"restart-wait"',
			);
			const supervisor = join(f.dir, "supervisor.log");
			expect(readFileSync(supervisor, "utf8")).toContain(
				"waiting up to four minutes",
			);
			f.items.push({ ...item(3), metadata: { executor } });
			const request = join(dispatchRequestsDirectory(directory), item(3).id);
			writeFileSync(request, "");
			await until(() =>
				readFileSync(log, "utf8").includes('"event":"request-held"'),
			);
			expect(existsSync(request)).toBe(true);
			elapsed = 2 * 60_000;
			resumeUpdateCheck.resolve();
			await until(() => updateChecks >= 3);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			await f.renewOnce();
			await until(() => f.events.some((event) => event.verb === "heartbeat"));
			if (executor === "codex") elapsed = 4 * 60_000;
			else f.releases[0]!();
			await until(() => exited);
			expect(await running).toBe(RUNNER_UPDATE_EXIT_CODE);
			expect(starts().map((event) => event.args[6])).toEqual([item().id]);
			expect(existsSync(request)).toBe(true);
			expect(readFileSync(supervisor, "utf8")).toContain(
				executor === "codex"
					? "wait ended with unfinished runs"
					: "no active runs left",
			);
			if (executor === "claude-code")
				expect(f.events.some((event) => event.verb === "settle")).toBe(true);
		} finally {
			elapsed = 4 * 60_000;
			resumeUpdateCheck.resolve();
			await f.cleanup();
			await running;
			drain.mockRestore();
			clock.mockRestore();
			delay.mockRestore();
			throughput.mockRestore();
			if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
			else process.env.TEDIX_CONFIG_DIR = previous;
		}
	},
);

describe("dispatcher admission", () => {
	it("starts settlement ahead of queued reads", async () => {
		const f = fixture();
		const release = Promise.withResolvers<void>();
		const started: string[] = [];
		f.deps.cli = async <T>(args: string[]) => {
			started.push(args[5]!);
			await release.promise;
			return {} as T;
		};
		const dispatcher = f.restart();
		const call = (verb: string) =>
			dispatcher["call"](["work", verb, item().id]);
		const reads = Array.from({ length: 42 }, () => call("get"));
		try {
			await new Promise<void>((resolve) => setImmediate(resolve));
			const inFlight = started.length;
			expect(inFlight).toBeGreaterThan(0);
			expect(inFlight).toBeLessThan(reads.length);
			const settlement = call("settle");
			release.resolve();
			await Promise.all([...reads, settlement]);
			expect(started[inFlight]).toBe("settle");
		} finally {
			release.resolve();
		}
	});

	it("renews while a pickup read is blocked", async () => {
		const f = fixture();
		const release = Promise.withResolvers<void>();
		let pickupBlocked = false;
		let blockPickup = false;
		const cli = f.deps.cli!;
		const heartbeat = f.deps.createHeartbeat!;
		f.deps.createHeartbeat = (scope) => async (receipt) => {
			expect(receipt).toMatchObject({
				itemId: item().id,
				session: expect.stringMatching(/^codex:/),
				executorKey: "local-acme",
				attemptId: "fictional-attempt",
			});
			return heartbeat(scope)(receipt);
		};
		f.deps.cli = async (args, ...rest) => {
			if (args[5] === "list" && blockPickup && !pickupBlocked) {
				pickupBlocked = true;
				await release.promise;
			}
			return cli(args, ...rest);
		};
		const dispatcher = f.restart();
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);

			const pickup = () =>
				dispatcher["call"]([
					"work",
					"list",
					"--input",
					'{"dispatchReadyOnly":true}',
				]);
			blockPickup = true;
			const first = pickup();
			await until(() => pickupBlocked);
			const offset = f.events.length;
			await f.renewOnce();
			await until(() =>
				f.events.slice(offset).some((event) => event.verb === "heartbeat"),
			);
			const second = pickup();
			release.resolve();
			await Promise.all([first, second]);
			expect(
				f.events
					.slice(offset)
					.filter((event) => ["list", "heartbeat"].includes(event.verb))
					.map((event) => event.verb),
			).toEqual(["heartbeat", "list", "list"]);
		} finally {
			release.resolve();
			for (const done of f.releases) done();
			await dispatcher.drain();
		}
	});
	it.each(["running", "settled"] as const)(
		"recovers saved commit proof during slow startup when the Attempt is %s",
		async (state) => {
			const f = fixture();
			const attemptId = "fictional-proof-attempt";
			const session = "codex:proof-session";
			saveReceipt(f.dir, {
				phase: "settling",
				admissionState: "admitted",
				attemptId,
				session,
				executorKey: "local-acme",
				repo: f.dir,
				outcome: "succeeded",
				pendingCommitProof: "Finished work",
				laneResult: completedResult(),
			});
			f.control.history.data = [
				{
					id: attemptId,
					externalSessionKey: session,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					runtimeState: "running",
					outcome: null,
				},
			];
			if (state === "settled") {
				// A lost settlement reply can leave proof on disk after the server accepted it.
				const heartbeat = f.deps.createHeartbeat!;
				f.deps.createHeartbeat = (scope) => async (receipt) => {
					await heartbeat(scope)(receipt);
					// Settlement wins the race after the startup projection was read.
					Object.assign(f.control.history.data[0]!, {
						runtimeState: "finished",
						outcome: "succeeded",
					});
					throw new CliReadError("STALE_ATTEMPT", "CONFLICT", 409);
				};
			}
			const reading = Promise.withResolvers<void>();
			const release = Promise.withResolvers<void>();
			f.deps.budgets = async () => {
				reading.resolve();
				await release.promise;
				return {};
			};
			const replacement = f.restart();
			const pass = replacement.tick();
			try {
				await reading.promise;
				expect(
					f.events.some(
						(e) =>
							e.verb === "heartbeat" && e.env.TEDIX_AGENT_SESSION === session,
					),
				).toBe(true);
			} finally {
				release.resolve();
				await pass;
			}
			expect(f.briefs).toHaveLength(0);
			expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(
				state === "settled" ? 0 : 1,
			);
			expect(readReceipt(f.dir)).toMatchObject({
				phase: "settled",
				outcome: "succeeded",
			});
			expect(replacement.hasActiveRuns).toBe(false);
		},
	);
	it.each(["settling", "settled"] as const)(
		"removes the landed checkout when Work is already completed and the local receipt is %s",
		async (phase) => {
			const f = fixture();
			const { repo, git } = gitFixture();
			f.items.splice(1);
			const work = f.items[0]!;
			work.disposition = "completed";
			const run = join(f.dir, "runs", `${work.id}-${work.version}`);
			const checkout = join(run, "repo");
			git(["worktree", "add", "--detach", checkout, "origin/main"]);
			writeFileSync(join(run, "brief.md"), "Saved brief");
			saveReceipt(
				f.dir,
				{
					phase,
					admissionState: "admitted",
					attemptId: "closed-attempt",
					repo: checkout,
					sourceRepo: repo,
					outcome: "succeeded",
					pendingCommitProof: "Finished work",
				},
				work,
			);
			f.deps.cleanup = (source, destination, evict, refused) =>
				cleanupLaneWorktree(source, destination, () => false, evict, refused);

			const dispatcher = f.restart();
			await dispatcher.tick();
			await dispatcher.drain();

			expect(readReceipt(f.dir, work).pendingCommitProof).toBeUndefined();
			expect(existsSync(checkout)).toBe(false);
			expect(git(["worktree", "list"])).not.toContain(checkout);
			const archive = join(f.dir, "archive");
			expect(
				readFileSync(
					join(archive, readdirSync(archive)[0]!, "brief.md"),
					"utf8",
				),
			).toBe("Saved brief");
			expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
		},
	);

	it.each([
		{ disposition: "completed", landed: true, removed: true },
		{ disposition: "completed", landed: false, removed: false },
		{ disposition: "accepted", landed: true, removed: false },
	] as const)(
		"sweeps retry checkouts only with completed and landed Work ($disposition, landed=$landed)",
		async ({ disposition, landed, removed }) => {
			const f = fixture();
			const { repo, git } = gitFixture();
			const work = f.items[0]!;
			work.disposition = disposition;
			const runName = `${work.id}-${work.version}`;
			const run = join(f.dir, "runs", runName);
			const checkout = join(run, "repo");
			const sibling = join(run, "repo-2");
			git(["worktree", "add", "--detach", checkout, "origin/main"]);
			git(["worktree", "add", "--detach", sibling, "origin/main"]);
			// An older revision's receipt can point at a later revision's
			// checkout, leaving only a sibling in the older folder.
			const older = { ...work, version: work.version - 1 };
			const olderRun = join(f.dir, "runs", `${older.id}-${older.version}`);
			const olderCheckout = join(olderRun, "repo");
			git(["worktree", "add", "--detach", olderCheckout, "origin/main"]);
			writeFileSync(join(run, "brief.md"), "Saved brief");
			writeFileSync(join(run, "run.log"), "Saved log");
			writeFileSync(join(checkout, "draft.txt"), "Keep uncommitted work");
			writeFileSync(join(olderCheckout, "draft.txt"), "Keep earlier work");
			const staleMain = git(["rev-parse", "origin/main"]);
			git([
				"-c",
				"commit.gpgsign=false",
				"commit",
				"--allow-empty",
				"-m",
				"Finish the Work",
				"-m",
				`Work-Item: ${work.id}`,
			]);
			if (landed) {
				git(["push", "origin", "main"]);
				// Landing may happen in another mirror while this dispatcher is idle.
				git(["update-ref", "refs/remotes/origin/main", staleMain]);
			}
			for (const item of [older, work])
				saveReceipt(
					f.dir,
					{
						phase: "deferred",
						admissionState: "admitted",
						attemptId: `failed-attempt-${item.version}`,
						repo: checkout,
						sourceRepo: repo,
						outcome: "failed",
						retentionSettledAt: Date.now(),
					},
					item,
				);
			const sizes = join(f.dir, "run-sizes.state");
			writeFileSync(
				sizes,
				JSON.stringify({
					[runName]: { bytes: 42, key: "old", at: Date.now() },
				}),
			);
			f.deps.workCommits = mainWorkCommits;
			f.deps.cleanup = (source, destination, evict, refused) =>
				cleanupLaneWorktree(source, destination, () => false, evict, refused);
			const measure = spyOn(f.deps, "directoryBytes");
			const dispatcher = f.restart();
			dispatcher.maintenance.afterPickup([], new Map());
			await dispatcher.drain();

			expect(existsSync(run)).toBe(!removed);
			expect(existsSync(olderRun)).toBe(!removed);
			if (!removed) {
				expect(existsSync(checkout)).toBe(true);
				expect(existsSync(sibling)).toBe(true);
				return;
			}
			expect(git(["worktree", "list"])).not.toContain(run);
			expect(git(["show", `refs/lane-evicted/${runName}/repo:draft.txt`])).toBe(
				"Keep uncommitted work",
			);
			const archive = join(f.dir, "archive");
			const saved = join(
				archive,
				readdirSync(archive).find((name) => name.startsWith(`${runName}-`))!,
			);
			expect(readFileSync(join(saved, "brief.md"), "utf8")).toBe("Saved brief");
			expect(readFileSync(join(saved, "run.log"), "utf8")).toBe("Saved log");
			expect(measure).not.toHaveBeenCalledWith(run, expect.anything());
			expect(JSON.parse(readFileSync(sizes, "utf8"))).toEqual({});
		},
	);

	it("holds a fresh checkout when disk drops below the floor during routing", async () => {
		const f = fixture();
		f.items.splice(1);
		let freeBytes = Number.MAX_SAFE_INTEGER;
		f.deps.freeDiskBytes = () => freeBytes;
		const provision = spyOn(f.deps, "provision");
		const dispatcher = f.restart();
		const rules = dispatcher.rules.forRun.bind(dispatcher.rules);
		dispatcher.rules.forRun = async () => {
			freeBytes = 49_000_000_000;
			return rules();
		};

		await dispatcher.tick();
		await dispatcher.drain();

		expect(provision).not.toHaveBeenCalled();
		expect(f.releases).toHaveLength(0);
		expect(
			existsSync(
				join(f.dir, "runs", `${f.items[0]!.id}-${f.items[0]!.version}`),
			),
		).toBe(false);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			"49.0 GB available",
		);
	});

	it("finds this session's Attempt on the second history page after an ambiguous admission", async () => {
		const f = fixture();
		saveReceipt(f.dir, {
			phase: "deferred",
			admissionState: "unknown",
			session: "codex:lost-session",
			executorKey: "local-acme",
			recheckAt: Date.now() - 60_000,
			note: "Database temporarily unavailable",
		});
		f.control.history.data = Array.from({ length: 120 }, (_, index) => ({
			id: `historical-${index}`,
			startedAt: new Date(Date.now() - index * 1000).toISOString(),
			outcome: "failed",
			metadata: { dispatchVersion: 1 },
		}));
		Object.assign(f.control.history.data[119]!, {
			externalSessionKey: "codex:lost-session",
			outcome: null,
			metadata: { dispatchVersion: 2 },
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
		});
		await f.dispatcher.tick();
		await f.dispatcher.drain();
		expect(
			f.events.filter((event) => event.verb === "start" && event.input),
		).toHaveLength(0);
		expect(readReceipt(f.dir)).toMatchObject({
			attemptId: "historical-119",
			admissionState: "admitted",
			outcome: "failed",
		});
		expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(1);
	});
	it("kills a child that ignores SIGTERM after the lease grace period", async () => {
		const child = spawn(
			process.execPath,
			[
				"-e",
				'process.on("SIGTERM", () => console.log("ignored")); console.log("ready"); setInterval(() => {}, 1000)',
			],
			{ detached: true, stdio: ["ignore", "pipe", "pipe"] },
		);
		const exited = once(child, "exit");
		let now = 1_800_000_000_000;
		const clock = spyOn(Date, "now").mockImplementation(() => now);
		let leaseCheck!: () => void;
		let heartbeat!: () => void;
		const timer = spyOn(globalThis, "setInterval").mockImplementation(((
			callback: () => void,
			ms: number,
		) => {
			if (ms === 1000) leaseCheck = callback;
			else heartbeat = callback;
			return setTimeout(() => {}, 60_000);
		}) as typeof setInterval);
		const { dispatcher, items, control, releases, events, dir } = fixture();
		control.spawnPid = child.pid;
		const timeouts = spyOn(globalThis, "setTimeout");
		try {
			await once(child.stdout!, "data");
			await dispatcher.tick();
			await until(() => releases.length === 1);
			const ignored = once(child.stdout!, "data");
			const offset = timeouts.mock.calls.length;
			now += 300_001;
			leaseCheck();
			expect(String((await ignored)[0])).toContain("ignored");
			const receiptPath = receiptFile(dir);
			expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
				interrupted: true,
				outcome: "expired",
				phase: "running",
			});
			for (let tick = 0; tick < 10; tick++) {
				leaseCheck();
				heartbeat();
			}
			expect(events.some((event) => event.verb === "heartbeat")).toBe(false);
			expect(child.signalCode).toBeNull();
			const escalation = timeouts.mock.calls
				.slice(offset)
				.filter(([, delay]) => delay === 5_000);
			expect(escalation).toHaveLength(1);
			escalation[0]![0]();
			const [code, signal] = await exited;
			expect(code).toBeNull();
			expect(signal).toBe("SIGKILL");
			releases[0]!();
			await dispatcher.drain();
			expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toMatchObject({
				interrupted: true,
				outcome: "expired",
			});
			const log = readFileSync(join(dir, "dispatcher.log"), "utf8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(log.filter((row) => row.event === "lease-expired")).toHaveLength(
				1,
			);
		} finally {
			if (child.exitCode === null && child.signalCode === null)
				process.kill(-child.pid!, "SIGKILL");
			await exited;
			for (const release of releases) release();
			await dispatcher.drain();
			timeouts.mockRestore();
			timer.mockRestore();
			clock.mockRestore();
		}
	}, 15_000);
	it.each(["expired", "failed"])(
		"rechecks a deferred %s Attempt on request and respects a retained hold",
		async (outcome) => {
			const f = fixture();
			f.control.releaseTurnsImmediately = true;
			const work = f.items[0]!;
			const previous = {
				phase: "deferred",
				admissionState: "admitted",
				attemptId: "99999999-9999-4999-8999-999999999999",
				outcome,
				session: "codex:previous",
				executorKey: "key",
			};
			const starts = () =>
				f.events.filter((e) => e.verb === "start" && e.args[4] === "work");
			saveReceipt(f.dir, { ...previous, held: true });
			await f.dispatcher.startRequested(work.id);
			await f.dispatcher.drain();
			expect(starts()).toHaveLength(0);
			saveReceipt(f.dir, previous);
			await f.dispatcher.startRequested(work.id);
			await f.dispatcher.drain();
			expect(starts()).toHaveLength(1);
		},
	);
	it.each(["poll", "direct"])(
		"admits only matching cross-project repository Work through %s",
		async (entry) => {
			await using f = fixture({ autoCleanup: false });
			const repository = "example/product";
			const otherProject = "44444444-4444-4444-8444-444444444444";
			const provenance = { githubFullName: repository };
			const otherRepositoryPin = {
				...item(3).metadata,
				laneDispatch: { repository: "example/ops" },
			};
			const rows = [
				{ ...item(1), projectId: otherProject, provenance },
				{
					...item(2),
					projectId: otherProject,
					metadata: { ...item(2).metadata, laneDispatch: { repository } },
				},
				{
					...item(3),
					projectId: otherProject,
					metadata: otherRepositoryPin,
					provenance,
				},
				{ ...item(4), projectId: otherProject },
				item(5),
			];
			f.items.splice(0, f.items.length, ...rows);
			f.deps.repository = async () => repository;
			f.control.releaseTurnsImmediately = true;
			const dispatcher = f.restart();

			if (entry === "poll") await dispatcher.tick();
			else for (const row of rows) await dispatcher.startRequested(row.id);
			await dispatcher.drain();

			const starts = f.events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			);
			expect(starts.map((event) => event.args[6]).sort()).toEqual([
				rows[0]!.id,
				rows[1]!.id,
				rows[4]!.id,
			]);
		},
	);

	it("starts each ready item once under its native session and persists settlement", async () => {
		const { dispatcher, events, releases, dir, items } = fixture({
			itemCount: 3,
		});
		const readyIds = items.map(({ id }) => id);
		items.push(
			{ ...item(4), projectId: null },
			{ ...item(5), workKind: "legal", accountableOwnerId: null },
			{ ...item(6), startAt: new Date(Date.now() + 60_000).toISOString() },
		);
		await dispatcher.tick();
		await until(() => releases.length === 3);
		await dispatcher.tick();
		expect(releases).toHaveLength(3);
		const starts = events.filter(
			(event) => event.verb === "start" && event.input,
		);
		expect(starts.map((event) => event.args[6]).sort()).toEqual(readyIds);
		expect(starts[0]!.env.TEDIX_AGENT_SESSION).toMatch(/^codex:33333333/);
		expect(starts[0]!.env.TEDIX_EXTERNAL_AGENT).toBe("local-acme");
		expect(starts[0]!.input).toMatchObject({
			metadata: {
				dispatchVersion: 2,
				runnerRulesVersion: 3,
				rulesRevision: 7,
			},
		});
		for (const release of releases) release();
		await dispatcher.drain();
		expect(events.filter((event) => event.verb === "settle")).toHaveLength(3);
		expect(readReceipt(dir).phase).toBe("settled");
	});

	it("stops asking to complete once the server refuses this Attempt", async () => {
		const { dispatcher, items, control, events, releases, dir } = fixture();
		control.settlementError = new CliReadError(
			'Tedix CLI read failed (exit 2): {"message":"MCP tool error: FORBIDDEN: Work Item completion requires its owner or steward"}',
		);
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const path = receiptFile(dir);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({
			phase: "deferred",
			held: true,
			outcome: "succeeded",
			completionPending: false,
		});
		expect(saved.completionError).toContain("FORBIDDEN");
		saved.completionRetryAt = 0;
		writeFileSync(path, JSON.stringify(saved));
		const asks = () =>
			events.filter((e) => ["settle", "complete", "attempts"].includes(e.verb))
				.length;
		const before = asks();
		for (let pass = 0; pass < 3; pass++) await dispatcher.tick();
		expect(asks()).toBe(before);
		expect(releases).toHaveLength(1);
		// The refusal is recorded on the Work and its owner is asked, once.
		const holds = events.filter((e) => e.verb === "edit");
		expect(holds).toHaveLength(1);
		expect(holds[0]!.input).toEqual({
			expectedWorkItemVersion: 2,
			laneDispatch: {
				state: "held",
				reason: "The agent finished, but Tedix refused to complete the task.",
				note: expect.stringContaining("FORBIDDEN"),
			},
		});
		expect(holds[0]!.env.TEDIX_AGENT_SESSION).toBeUndefined();
		const requests = events.filter((e) => e.verb === "interaction-create");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.input).toMatchObject({
			workItemId: item().id,
			kind: "input",
			notificationReason: "failure",
			requestedFrom: { type: "user", id: "fictional-owner" },
			metadata: {
				source: "lane-dispatch-blocker",
				laneBlocker: {
					kind: "execution_hold",
					executor: "codex",
					workVersion: 3,
				},
			},
		});
		expect(JSON.parse(readFileSync(path, "utf8")).holdRecorded).toBe(true);
	});
	it.each(["codex", "claude-code"] as const)(
		"fails a successful %s process exit if one correction leaves no declaration",
		async (executor) => {
			const f = fixture({ executor });
			f.control.declareCompleted = false;
			f.control.finalMessage =
				executor === "codex" ? "No result yet." : "TEDIX_LANE_RESULT {";
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await until(() => f.releases.length === 2);
			f.control.finalMessage = "Recovery remains unverified.";
			f.control.releaseTurnsImmediately = true;
			f.releases[1]!();
			await f.dispatcher.drain();
			expect(f.briefs).toHaveLength(2);
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
				'"event":"session-result-unreadable"',
			);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
			expect(f.events.some(requestsCompletion)).toBe(false);
		},
	);
	it("rejects a completion declaration for another Work Item", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), workItemId: item(2).id })}`;
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await f.dispatcher.drain();
		expect(f.events.some(requestsCompletion)).toBe(false);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"failed",
		);
	});
	it("fails a landed but unconfirmed result that has no commit on main", async () => {
		const f = fixture();
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), outcome: "landed_unverified", unverified: "The deploy could not be read" })}`;
		await runTurn(f);
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("failed");
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
	it.each(["retained receipt", "canonical history"])(
		"retries an unproven landing from %s",
		async (source) => {
			const f = fixture();
			f.control.releaseTurnsImmediately = true;
			const work = f.items[0]!;
			const laneResult = {
				...completedResult(),
				outcome: "landed_unverified",
				unverified: "The deploy could not be read",
			};
			f.control.history.data = [
				{
					id: "prior-failed-attempt",
					outcome: "failed",
					metadata: { dispatchVersion: work.version, laneResult },
				},
			];
			if (source === "retained receipt")
				writeFileSync(
					join(f.dir, `${work.id}-${work.version}.json`),
					JSON.stringify({
						itemId: work.id,
						version: work.version,
						phase: "settled",
						admissionState: "admitted",
						attemptId: "prior-failed-attempt",
						outcome: "failed",
						laneResult,
					}),
				);
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			expect(
				f.events.filter((event) => event.verb === "start" && event.input),
			).toHaveLength(1);
			expect(f.events.filter((event) => event.verb === "edit")).toHaveLength(0);
		},
	);
	it("does not use skill revision evidence from another Attempt", async () => {
		const { dispatcher, items, control, events, releases } = fixture();
		items[0]!.workKind = "coding";
		items[0]!.metadata = {
			...items[0]!.metadata,
			artifactKind: "skill_revision",
			artifactSkillId: "66666666-6666-4666-8666-666666666666",
			artifactSkillRevision: 3,
		};
		control.evidence.data = [
			{
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "another-attempt",
				kind: "skill_revision",
				uri: "skill://runs/44444444-4444-4444-8444-444444444444",
			},
		];
		await dispatcher.tick();
		await until(() => releases.length === 1);
		releases[0]!();
		await dispatcher.drain();
		const settlement = events.find((event) => event.verb === "settle")!.args;
		expect(settlement[settlement.indexOf("--outcome") + 1]).toBe("failed");
		expect(events.some((event) => event.verb === "status")).toBe(false);
	});
	it("stops before admission when the owner revises Work during preparation, then admits the new revision", async () => {
		const f = fixture();
		f.control.releaseTurnsImmediately = true;
		const preparing = Promise.withResolvers<void>();
		const gate = Promise.withResolvers<void>();
		const thread = f.deps.thread!;
		f.deps.thread = async (...args) => {
			preparing.resolve();
			await gate.promise;
			return thread(...args);
		};
		const dispatcher = f.restart();
		const starts = () =>
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work");
		try {
			await dispatcher.tick();
			await preparing.promise;
			f.items[0]!.version = 3;
			await dispatcher.tick();
		} finally {
			gate.resolve();
		}
		await dispatcher.drain();
		expect(starts()).toHaveLength(0);
		expect(f.events.some((e) => e.verb === "settle")).toBe(false);
		expect(readReceipt(f.dir)).toMatchObject({
			phase: "deferred",
			admissionState: "not_sent",
		});
		await dispatcher.tick();
		await dispatcher.drain();
		expect(starts()).toHaveLength(1);
		expect(starts()[0]!.input?.metadata).toMatchObject({ dispatchVersion: 3 });
	});
	it("protects the run folder during preparation and restores it before writing the first brief", async () => {
		const f = fixture();
		f.control.releaseTurnsImmediately = true;
		const { id, version } = f.items[0]!;
		const directory = join(f.dir, "runs", `${id}-${version}`);
		const recall = f.deps.recall!;
		let retentionWasBlocked = false;
		let firstBrief = "";
		f.deps.recall = async (...args) => {
			const lock = tryRunFolderLock(f.dir, id);
			retentionWasBlocked = !lock;
			lock?.release();
			// The fixture has no checkout on disk. Simulate the empty run
			// folder disappearing while the first brief is being prepared.
			rmdirSync(directory);
			const result = await recall(...args);
			firstBrief = result.brief;
			return result;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		expect(retentionWasBlocked).toBe(true);
		expect(f.briefs).toEqual([firstBrief]);
	});
	it("hands an admitted Attempt and its checkout to the replacement for its first turn", async () => {
		const f = fixture();
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		f.control.cleanupRemoves = true;
		const checkouts: string[] = [];
		f.deps.provision = (_source, destination) => {
			checkouts.push(destination);
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		const recall = f.deps.recall!;
		let runner!: ReturnType<typeof f.restart>;
		f.deps.recall = async (...args) => {
			// The stop lands after admission, while the brief is being built.
			runner.stop();
			return recall(...args);
		};
		runner = f.restart();
		const starts = () =>
			f.events.filter((e) => e.verb === "start" && e.args[4] === "work");
		await runner.tick();
		await runner.drain();
		expect(starts()).toHaveLength(1);
		expect(f.releases).toHaveLength(0);
		expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(0);
		const path = receiptFile(f.dir);
		const saved = JSON.parse(readFileSync(path, "utf8"));
		expect(saved).toMatchObject({
			phase: "admitted",
			admissionState: "admitted",
			firstTurnPending: true,
		});
		expect(existsSync(saved.repo)).toBe(true);

		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		f.deps.recall = recall;
		// The Attempt survived, but the replacement has lost the local registration.
		const heartbeat = f.deps.createHeartbeat!;
		f.deps.createHeartbeat = (scope) => async (receipt) => {
			if (f.control.threadSessions.length === 1)
				throw new Error(
					`Agent-Session "${saved.session}" has not been started.`,
				);
			return heartbeat(scope)(receipt);
		};
		const replacement = f.restart();
		await replacement.tick();
		await until(() => f.releases.length === 1);
		expect(starts()).toHaveLength(1);
		expect(checkouts).toEqual([saved.repo]);
		expect(f.control.threadSessions.at(-1)).toBe(saved.session.split(":")[1]);
		expect(f.briefs[0]).toContain(`already holds Attempt ${saved.attemptId}`);
		expect(f.briefs[0]).toContain(saved.repo);
		expect(
			JSON.parse(readFileSync(path, "utf8")).firstTurnPending,
		).toBeUndefined();
		f.releases[0]!();
		await replacement.drain();
		expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(1);
	});
	it("reads the Attempt limit once per Work version and checks again after a grant", async () => {
		const { dispatcher, items, events, control } = fixture({
			itemCount: 2,
		});
		const [held, other] = items as [DispatchItem, DispatchItem];
		control.releaseTurnsImmediately = true;
		control.projectionReadiness.set(held.id, {
			ready: false,
			attemptLimitReached: true,
			reasons: [{ detail: "Attempt retry limit exhausted" }],
		});
		control.projectionReadiness.set(other.id, {
			ready: false,
			reasons: [{ detail: "Waiting for a dependency" }],
			gates: [
				{
					gate: "dependencies",
					evaluation: "failed",
					detail: "Waiting for a dependency",
				},
			],
		});
		const reads = () =>
			events
				.filter((event) => event.verb === "readiness-projection")
				.map((event) => event.input?.workItemIds);
		const poll = async () => {
			await dispatcher.tick();
			await dispatcher.drain();
		};
		const now = Date.now();
		const clock = spyOn(Date, "now");
		try {
			for (const minutes of [0, 5, 30, 60]) {
				clock.mockReturnValue(now + minutes * 60_000);
				await poll();
			}
			expect(reads()).toEqual([
				[held.id, other.id],
				[other.id],
				[other.id],
				[other.id],
			]);
			expect(events.filter((event) => event.verb === "start")).toHaveLength(0);

			held.version++;
			await poll();
			await poll();
			expect(reads().slice(-2)).toEqual([[held.id, other.id], [other.id]]);

			held.attemptGrantCount++;
			control.projectionReadiness.delete(held.id);
			await poll();
			expect(reads().at(-1)).toEqual([held.id, other.id]);
			expect(
				events
					.filter((event) => event.verb === "start" && event.args[4] === "work")
					.map((event) => event.args[6]),
			).toEqual([held.id]);
		} finally {
			clock.mockRestore();
		}
	}, 15_000);

	it("starts nothing from a dispatch page whose rows lack the grant count", async () => {
		const { dispatcher, items, events } = fixture({ itemCount: 1 });
		delete (items[0] as Partial<DispatchItem>).attemptGrantCount;
		await dispatcher.tick().catch(() => undefined);
		await dispatcher.drain();
		expect(events.filter((event) => event.verb === "start")).toHaveLength(0);
	});

	it("shares poll projections and retains each fence when settlement fails", async () => {
		const { dispatcher, releases, dir, events, control } = fixture({
			itemCount: 3,
		});
		control.settlementError = new Error("Transient settlement failure");
		await dispatcher.tick();
		await until(() => releases.length === 3);
		for (const verb of ["attempts-projection", "readiness-projection"]) {
			expect(
				events
					.filter((event) => event.verb === verb)
					.map((event) => event.input?.workItemIds),
			).toEqual([[item(1).id, item(2).id, item(3).id]]);
		}
		for (const release of releases) release();
		await dispatcher.drain();
		const saved = readReceipt(dir);
		expect(saved).toMatchObject({
			phase: "settling",
			attemptId: "fictional-attempt",
			outcome: "succeeded",

			settlementRetries: 1,
		});
		expect(saved.recheckAt).toBeGreaterThan(Date.now());
	});

	it("renews a run the previous runner left before its first pass reads finish", async () => {
		const f = fixture();
		f.items.splice(1);
		writeFileSync(
			join(f.dir, `${item().id}-2.json`),
			JSON.stringify({
				itemId: item().id,
				version: 2,
				phase: "running",
				admissionState: "admitted",
				attemptId: "fictional-left-attempt",
				session: "codex:left-session",
				executorKey: "local-acme",
				repo: f.dir,
			}),
		);
		f.control.history.data = [
			{
				id: "fictional-left-attempt",
				externalSessionKey: "codex:left-session",
				runtimeState: "running",
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
			},
		];
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.deps.budgets = async () => {
			await blocked;
			return {};
		};
		const tick = f.restart().tick();
		try {
			await until(() =>
				f.events.some(
					(event) =>
						event.verb === "heartbeat" &&
						event.env.TEDIX_AGENT_SESSION === "codex:left-session",
				),
			);
			expect(f.events.some((event) => event.verb === "attempts")).toBe(false);
		} finally {
			release();
			await tick.catch(() => {});
		}
	});
	it("keeps a restarted Attempt admitted while its configured route is in backoff", async () => {
		const f = fixture();
		f.items.splice(1);
		const id = item().id;
		const attemptId = "fictional-left-attempt";
		const session = "codex:left-session";
		const model = "example/resume";
		const routing = { executor: "codex", configuredModel: model };
		const path = join(f.dir, `${id}-2.json`);
		writeFileSync(
			path,
			JSON.stringify({
				itemId: id,
				version: 2,
				phase: "running",
				admissionState: "admitted",
				attemptId,
				session,
				executorKey: "local-acme",
				repo: f.dir,
				routing,
			}),
		);
		const now = Date.now();
		for (const failedAttempt of ["prior-one", "prior-two"]) {
			recordRouteResult(
				f.dir,
				{
					itemId: id,
					version: 2,
					phase: "settled",
					attemptId: failedAttempt,
					outcome: "failed",
					routing,
					failure: {
						source: "runner",
						category: "runner_error",
						step: "execution",
					},
					note: "The ACP turn lost its terminal result.",
				},
				now,
			);
		}
		f.control.history.data = [
			{
				id: attemptId,
				externalSessionKey: session,
				runtimeState: "running",
				expiresAt: new Date(now + 300_000).toISOString(),
			},
		];
		f.control.releaseTurnsImmediately = true;
		const runner = f.restart();
		await runner.tick();
		await runner.drain();
		const events = readFileSync(join(f.dir, "dispatcher.log"), "utf8")
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(events.map(({ event }) => event)).not.toContain("restart-resume");
		expect(events.map(({ event }) => event)).not.toContain("routed");
		expect(
			events.find(({ event }) => event === "restart-resume-paused")?.reason,
		).toContain("The ACP turn lost its terminal result.");
		expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
		expect(JSON.parse(readFileSync(path, "utf8")).attemptId).toBe(attemptId);
	});

	it.each(["claude-code", "codex"] as const)(
		"continues a %s turn that ended on a pending background task",
		async (executor) => {
			const f = fixture({ executor });
			f.items.splice(1);
			f.control.declareCompleted = false;
			f.control.finalMessage =
				"The type-check is still running; I'll continue when it reports back.";
			const sessions: string[] = [];
			f.control.duringTurn = (sessionKey) => {
				sessions.push(sessionKey);
			};
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await until(() => f.releases.length === 2);
			expect(f.briefs[1]).toContain("wait for it in the foreground");
			expect(f.briefs[1]).toContain(
				executor === "codex" ? "--output-schema" : "TEDIX_LANE_RESULT <json>",
			);
			expect(f.events.some((event) => event.verb === "settle")).toBe(false);
			f.control.declareCompleted = true;
			f.control.finalMessage = "Type-check passed.";
			f.releases[1]!();
			await f.dispatcher.drain();
			expect(new Set(sessions).size).toBe(1);
			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
				'"event":"session-result-corrected"',
			);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).not.toBe(
				"failed",
			);
		},
	);

	it("hands a killed agent's checkout to a fresh Attempt when the old lease is too short to resume", async () => {
		const f = fixture();
		const { repo: source, git } = gitFixture();
		const work = f.items.pop()!;
		const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
		await provisionLaneWorktree(source, repo);
		const retainedFile = join(repo, "unfinished.txt");
		writeFileSync(retainedFile, "retained edit\n");
		const child = spawn(
			process.execPath,
			["-e", "setInterval(() => {}, 1000)"],
			{
				detached: true,
				stdio: "ignore",
			},
		);
		const exited = once(child, "exit");
		child.kill("SIGKILL");
		expect(await exited).toEqual([null, "SIGKILL"]);

		const attemptId = "99999999-9999-4999-8999-999999999999";
		const session = "codex:killed-agent";
		saveReceipt(f.dir, {
			phase: "running",
			admissionState: "admitted",
			attemptId,
			session,
			executorKey: "key",
			pid: child.pid,
			repo,
			sourceRepo: source,
			baseCommit: git(["rev-parse", "HEAD"], repo),
		});
		const attempt = {
			id: attemptId,
			externalSessionKey: session,
			metadata: { dispatchVersion: work.version },
		};
		f.control.history.data = [
			{
				...attempt,
				outcome: null,
				expiresAt: new Date(Date.now() + 20_000).toISOString(),
			},
		];
		f.control.heartbeatExpiry = true;
		f.control.cleanupRemoves = true;
		const runner = f.restart();
		runner.options.repo = source;
		await runner.tick();
		await runner.drain();
		const settle = f.events.find(({ verb }) => verb === "settle")!.args;
		expect(settle[settle.indexOf("--outcome") + 1]).toBe("expired");
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).not.toContain(
			'"event":"run-failed"',
		);

		f.control.history.data = [
			{
				...attempt,
				outcome: "expired",
				summary: settle[settle.indexOf("--note") + 1],
			},
		];
		f.items.push(work);
		await runner.tick();
		await until(() => f.releases.length === 1);
		try {
			expect(readReceipt(f.dir).attemptId).not.toBe(attemptId);
			expect(f.briefs[0]).toContain(`Reuse the retained worktree ${repo}`);
			expect(readFileSync(retainedFile, "utf8")).toBe("retained edit\n");
		} finally {
			f.releases[0]!();
			await runner.drain();
		}
	});

	it.each(["missing session", "CLI version change"] as const)(
		"re-admits a restarted run after a %s in the same checkout, with its commits",
		async (cause) => {
			const f = fixture({
				executor: cause === "missing session" ? "codex" : "opencode",
			});
			f.items.splice(1);
			f.control.uniqueAttempts = true;
			f.control.heartbeatExpiry = true;
			const git = (repo: string, ...args: string[]) =>
				spawnSync("git", ["-C", repo, ...args], {
					encoding: "utf8",
				}).stdout.trim();
			const checkouts: string[] = [];
			f.deps.provision = (_source, destination) => {
				checkouts.push(destination);
				mkdirSync(destination, { recursive: true });
				git(destination, "init", "-q");
				git(
					destination,
					"-c",
					"user.name=t",
					"-c",
					"user.email=t@example.test",
					"commit",
					"-q",
					"--allow-empty",
					"-m",
					"Base",
				);
				return destination;
			};
			f.deps.baseCommit = (repo) => git(repo, "rev-parse", "HEAD");
			const recall = f.deps.recall!;
			let runner!: ReturnType<typeof f.restart>;
			f.deps.recall = async (...args) => {
				runner.stop();
				return recall(...args);
			};
			runner = f.restart();
			await runner.tick();
			await runner.drain();
			const path = join(f.dir, `${item(1).id}-2.json`);
			const saved = JSON.parse(readFileSync(path, "utf8"));
			expect(saved).toMatchObject({
				phase: "admitted",
				firstTurnPending: true,
			});
			writeFileSync(join(saved.repo, "change.txt"), "work\n");
			git(saved.repo, "add", "change.txt");
			git(
				saved.repo,
				"-c",
				"user.name=t",
				"-c",
				"user.email=t@example.test",
				"commit",
				"-q",
				"-m",
				"Fictional change before the restart",
			);

			f.deps.recall = recall;
			f.control.history.data = [
				{
					id: saved.attemptId,
					externalSessionKey: saved.session,
					outcome: null,
					expiresAt: new Date(Date.now() + 300_000).toISOString(),
					metadata: { dispatchVersion: 2 },
				},
			];
			const thread = f.deps.thread!;
			if (cause === "missing session") {
				f.deps.thread = async (...args) => {
					if (args[3]) throw new Error("Provider session not found");
					return thread(...args);
				};
			} else {
				f.deps.thread = async (...args) => {
					const prepared = await thread(...args);
					prepared.thread.cliVersion = "1.2.4";
					return prepared;
				};
				const cli = f.deps.cli!;
				f.deps.cli = async (args, env) => {
					if (
						args[4] === "agent" &&
						args[5] === "start" &&
						env.TEDIX_AGENT_SESSION === saved.session &&
						args[args.indexOf("--agent-harness-version") + 1] === "1.2.4"
					)
						throw new CliReadError(
							"A session key is immutable: harness version changed",
							"immutable_session_conflict",
						);
					return cli(args, env);
				};
			}
			const replacement = f.restart();
			await replacement.tick();
			await replacement.drain();
			const settle = f.events.find((e) => e.verb === "settle")!.args;
			expect(settle[settle.indexOf("--outcome") + 1]).toBe("expired");
			const note = settle[settle.indexOf("--note") + 1]!;
			expect(note).toContain("Fictional change before the restart");
			expect(note).toContain("change.txt");
			const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
			expect(log).toContain('"event":"restart-session-lost"');
			expect(log).not.toContain('"event":"run-failed"');
			expect(log).not.toContain("clean retry");

			f.control.history.data = [
				{
					id: saved.attemptId,
					externalSessionKey: saved.session,
					outcome: "expired",
					summary: note,
					metadata: { dispatchVersion: 2 },
				},
			];
			await replacement.tick();
			await until(() => f.releases.length === 1);
			try {
				const retried = readReceipt(f.dir);
				expect(retried.attemptId).not.toBe(saved.attemptId);
				expect(retried.session).not.toBe(saved.session);
				expect(checkouts).toEqual([saved.repo]);
				expect(f.briefs[0]).toContain(
					`Reuse the retained worktree ${saved.repo}`,
				);
				expect(f.briefs[0]).toContain("Fictional change before the restart");
			} finally {
				f.releases[0]!();
				await replacement.drain();
			}
		},
	);

	it("ends a resume whose renewed Attempt lease is already over as a fallback, not a failed run", async () => {
		const f = fixture();
		f.items.splice(1);
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		f.control.cleanupRemoves = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		const recall = f.deps.recall!;
		let runner!: ReturnType<typeof f.restart>;
		f.deps.recall = async (...args) => {
			runner.stop();
			return recall(...args);
		};
		runner = f.restart();
		await runner.tick();
		await runner.drain();
		const saved = JSON.parse(
			readFileSync(join(f.dir, `${item(1).id}-2.json`), "utf8"),
		);
		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		f.deps.recall = recall;
		f.deps.createHeartbeat = () => async () => ({
			expiresAt: new Date(Date.now() - 1_000).toISOString(),
		});
		const replacement = f.restart();
		await replacement.tick();
		await replacement.drain();
		const log = readFileSync(join(f.dir, "dispatcher.log"), "utf8");
		expect(log).toContain('"event":"restart-resume-fallback"');
		expect(log).not.toContain("Admission returned no live lease");
	});
});

describe("structured dispatcher outcomes", () => {
	function liveFence(f: ReturnType<typeof fixture>) {
		const saved = readReceipt(f.dir);
		f.control.history.data = [
			{
				id: saved.attemptId,
				externalSessionKey: saved.session,
				outcome: null,
				expiresAt: new Date(Date.now() + 300000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
	}
	it("keeps evidence links from a deferred result in the Attempt settlement", async () => {
		const f = fixture({ executor: "claude-code" });
		const evidence = "tedix://example/evidence";
		const note = "Recorded the measurement plan in the Work comment.";
		const summary = "The measurement window remains open.";
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({
			...completedResult(),
			outcome: "deferred",
			reason: "Measurement window",
			notBefore: "2099-01-01T00:00:00Z",
			evidence,
			note,
			summary,
		})}`;
		await runTurn(f, () => liveFence(f));
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.input).toMatchObject({
			metadata: {
				laneResult: { outcome: "deferred", evidenceRefs: [evidence] },
			},
		});
		const prose = settle.args[settle.args.indexOf("--note") + 1];
		expect(prose).toContain(note);
		expect(prose).toContain(summary);
	});

	it("rejects already_satisfied without CI approval with actionable guidance", async () => {
		const f = fixture();
		f.items[0]!.workKind = "coding";
		f.control.finalMessage = `Already fixed on main\nTEDIX_LANE_RESULT ${JSON.stringify(
			{
				...completedResult(),
				outcome: "already_satisfied",
				commitSha: "b".repeat(40),
				runId: 123,
				workflowName: "Full suite hourly",
				minimumCommit: "abcdef1",
				rootCause: "Fixture parity mismatch",
			},
		)}`;
		f.deps.verifyExisting = async () => {
			throw new Error("Must not request CI proof without CI approval");
		};
		await runTurn(f, () => liveFence(f));
		const settle = f.events.find((e) => e.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("rejected");
		const note = settle.args[settle.args.indexOf("--note") + 1]!;
		expect(note).toContain("Result rejected");
		expect(note).toContain("outcome=landed_unverified with existingCommits");
		expect(note).toContain("Already fixed on main");
		expect(note).not.toContain("runner fault");
		expect(f.events.some((e) => e.verb === "approval-audit-list")).toBe(false);
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
});

it("caps orphan recovery blocker and log reasons for a 10 KB error", async () => {
	const { dispatcher, dir, items } = fixture();
	const work = items[0]!;
	saveReceipt(
		dir,
		{
			phase: "admitted",
			attemptId: "99999999-9999-4999-8999-999999999999",
			session: "codex:mine",
			executorKey: "key",
			admissionState: "admitted",
		},
		work,
	);
	const host = tickTakeoverHost(dispatcher);
	const error = new Error("x".repeat(10 * 1024));
	host.call = async () => {
		throw error;
	};
	const log = spyOn(host, "log");

	const { blockers } = await takeOverRetainedRuns(host);

	const reason = `Error: ${"x".repeat(293)}`;
	expect(blockers.get(work.id)).toBe(reason);
	expect(log).toHaveBeenCalledWith("orphan-recovery-deferred", work.id, reason);
});

it("keeps an orphan hold while a foreign Attempt lease is live", async () => {
	const { dispatcher, dir, control } = fixture();
	const attemptId = "99999999-9999-4999-8999-999999999999";
	saveReceipt(dir, {
		phase: "running",
		attemptId,
		session: "codex:mine",
		executorKey: "key",
		admissionState: "admitted",
	});
	control.history.data = [
		{
			id: attemptId,
			externalSessionKey: "codex:other-session",
			executorType: "external_agent",
			runtimeState: "running",
			outcome: null,
			startedAt: new Date(Date.now() - 600_000).toISOString(),
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
			metadata: { dispatchVersion: 2 },
		},
	];
	await dispatcher.tick();
	await dispatcher.drain();
	expect(readReceipt(dir).phase).toBe("running");
	expect(readFileSync(join(dir, "dispatcher.log"), "utf8")).toContain(
		'"orphan-held"',
	);
});

it("re-admits expired T3 Work in a separate checkout and backs off only the stuck provider", async () => {
	const f = fixture();
	const { repo: source } = gitFixture();
	const work = f.items[0]!;
	const attemptId = "99999999-9999-4999-8999-999999999999";
	const session = "t3:thread-1";
	const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
	await provisionLaneWorktree(source, repo);
	saveReceipt(f.dir, {
		phase: "running",
		admissionState: "admitted",
		attemptId,
		session,
		executorKey: "key",
		repo,
		sourceRepo: source,
		t3Turn: { marker: "prior turn", runId: "run-1" },
	});
	f.control.history.data = [
		{
			id: attemptId,
			externalSessionKey: session,
			runtimeState: "expired",
			outcome: "expired",
			metadata: { dispatchVersion: work.version },
		},
	];
	const check = { runId: "run-1", activity: "same", unchangedSince: 1000 };
	f.deps.t3StopRetainedTurn = async (_thread, turn) =>
		turn.stopCheck
			? {
					status: "abandoned",
					runId: "run-1",
					provider: "opencode",
					model: "amazon-bedrock/test",
				}
			: { status: "pending", check };
	const initial = f.restart();
	initial.options.repo = source;
	await initial.tick();
	await initial.drain();
	expect(readReceipt(f.dir).t3Turn).toMatchObject({ stopCheck: check });
	const starts = () =>
		f.events.filter(
			(event) => event.args[4] === "work" && event.verb === "start",
		);
	expect(starts()).toHaveLength(0);

	// Restart between observations: the receipt, not a process-local timer,
	// proves the old interrupt was sent.
	const retry = f.restart();
	retry.options.repo = source;
	f.control.releaseTurnsImmediately = true;
	await retry.tick();
	await retry.drain();
	expect(starts()).toHaveLength(1);
	expect(f.control.installed).toHaveLength(1);
	expect(f.control.installed[0]).not.toBe(repo);
	expect(existsSync(repo)).toBe(true);
	expect(f.briefs[0]).toContain(
		"may still be reachable by an abandoned T3 turn",
	);
	expect(
		retry.offers.routeBackoff(work, "t3", "opencode/amazon-bedrock/other"),
	).toContain("provider backoff");
	expect(
		retry.offers.routeBackoff(work, "t3", "opencode/azure/other"),
	).toBeUndefined();
});

describe("watching and steering a run", () => {
	const fromOwner = (id: string, body: string) => ({
		id,
		kind: "follow_up",
		body,
		senderType: "user",
		senderId: "fictional-owner",
		createdAt: "2026-11-19T10:00:00.000Z",
	});
	async function deferTurnEnd(failedReads: number) {
		const f = fixture();
		f.control.uniqueAttempts = true;
		f.control.releaseTurnsImmediately = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.deps.turnEndRetryMs = () => 0;
		const dispatcher = f.restart();
		f.control.stepReplies = Array.from(
			{ length: failedReads },
			() => new Error("Native call deadline elapsed"),
		);
		await dispatcher.tick();
		await dispatcher.drain();
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		const attempt = {
			id: "fictional-attempt-1",
			externalSessionKey: "codex:33333333-3333-4333-8333-000000000001",
			runtimeState: "running",
			outcome: null,
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
		};
		f.control.history.data = [attempt];
		return { ...f, dispatcher, attempt };
	}

	it("sends the original queued steps when a deferred turn-end read recovers", async () => {
		const { dispatcher, control, events } = await deferTurnEnd(3);
		const [original] = control.stepCalls;
		expect(original?.steps.length).toBeGreaterThan(0);
		const retryOffset = control.stepCalls.length;
		await dispatcher.tick();
		await dispatcher.drain();
		expect(control.stepCalls[retryOffset]).toEqual(original!);
		expect(events.find((event) => event.verb === "settle")?.args).toContain(
			"succeeded",
		);
	});

	it("cannot settle succeeded when all turn-end reads fail", async () => {
		const { dispatcher, events } = await deferTurnEnd(15);
		for (let retry = 0; retry < 4; retry++) {
			await dispatcher.tick();
			await dispatcher.drain();
		}
		const settle = events.find((event) => event.verb === "settle")!;
		expect(settle.args).toContain("failed");
		expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
			"Could not read follow-ups at turn end after three tries: Error: Native call deadline elapsed",
		);
		expect(
			events.filter(
				(event) => event.args[4] === "work" && event.verb === "start",
			),
		).toHaveLength(1);
	});

	it("does not declare success if the original Attempt expired before turn-end recovery", async () => {
		const f = await deferTurnEnd(3);
		const { dispatcher, attempt } = f;
		Object.assign(attempt, {
			runtimeState: "expired",
			outcome: "expired",
			expiresAt: new Date(Date.now() - 60_000).toISOString(),
		});
		f.items.splice(0);
		await dispatcher.tick();
		await dispatcher.drain();
		expect(
			f.events.some(
				(event) => event.verb === "settle" && event.args.includes("succeeded"),
			),
		).toBe(false);
	});

	it("does not pass a reserved action to the agent unless the accountable owner sent it", async () => {
		const body = "Send the invoice to the customer by e-mail.";
		expect(followUpRefusal(item(), fromOwner("m", body))).toBeUndefined();
		expect(
			followUpRefusal(item(), { ...fromOwner("m", body), senderType: "tedi" }),
		).toBe("Follow-up not applied: it needs the owner's own message");
		expect(
			followUpRefusal(
				{ accountableOwnerType: "tedi", accountableOwnerId: "fictional-owner" },
				fromOwner("m", body),
			),
		).toBe("Follow-up not applied: it needs the owner's own message");
		// Consent, MFA and sign-in stay with the person whoever asks.
		expect(
			followUpRefusal(item(), fromOwner("m", "Complete the MFA prompt.")),
		).toBe(
			"Follow-up not applied: consent, MFA and sign-in steps stay with the person",
		);
		expect(
			followUpRefusal(item(), {
				...fromOwner("m", "Also cover pricing."),
				senderId: "fictional-steward",
			}),
		).toBeUndefined();

		const f = fixture();
		f.control.stepReplies = [
			[{ ...fromOwner("message-1", body), senderId: "fictional-steward" }],
		];
		await runTurn(f);
		expect(f.briefs).toHaveLength(1);
		expect(f.control.stepCalls.flatMap((call) => call.applied)).toEqual([]);
		expect(
			f.control.stepCalls.flatMap(({ steps }) =>
				steps.map(({ kind, text }) => [kind, text]),
			),
		).toContainEqual([
			"error",
			"Follow-up not applied: it needs the owner's own message",
		]);
		expect(f.events.find((event) => event.verb === "settle")!.args).toContain(
			"succeeded",
		);
	});
});
