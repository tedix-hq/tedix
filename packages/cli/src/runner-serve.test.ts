import { CONTACT_LOST_EXIT } from "./agent-unavailable";
import { recordRouteResult } from "./lane-route-health";
import type { TaskContractTerms } from "@tedix/api-contract/schemas/task-contract-terms";
import { validateTaskReturnedValue } from "@tedix/api-contract/utils/task-contract-terms";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	realpathSync,
	rmSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { machineAttemptWorkspace } from "@tedix/api-contract/schemas/machine-grants";
import { registerAttemptCheckout } from "./attempt-checkout";
import { markOwnCheckout } from "./attempt-mark";
import { adoptMachineWorkspace } from "./lane-machine-workspace-lifecycle";
import { serveWork } from "./runner-serve";
import { tickTakeoverHost } from "./runner-tick";
import { takeOverRetainedRuns } from "./tick-takeover";
import { WorkRunner } from "./work-runner";
import { followUpRefusal } from "./run-steering";
import {
	AgentTurnUnconfirmedError,
	type LaneSessionDelivery,
} from "./lane-session";
import { mainWorkCommits } from "./lane-landing";
import { cleanupLaneWorktree } from "./lane-worktree-cleanup";
import { provisionLaneWorktree } from "./lane-worktree";
import type { DispatchItem } from "./lane-dispatch-projection";
import { writeRunnerDuty } from "./supervise-runner-records";
import { runnerKey } from "./supervise-runner-schema";
import {
	runnerDutyFromServeOptions,
	runnerServeArgs,
} from "./supervise-runner-process";
import { RUNNER_STOP_DRAIN_MS } from "./supervise-runner-drain";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runner-restart";
import { dispatchRequestsDirectory } from "./lane-dispatch-wake";
import { dispatcherRestartSignal } from "./dispatcher-health-source";
import { CliReadError } from "./hooks/cli-json-read";
import { beginFileLock } from "./local-file-lock";
import { runFolderSettled, tryRunFolderLock } from "./lane-run-guard";
import {
	cleanupRunnerFixtures,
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

afterEach(cleanupRunnerFixtures);

function workStarts(events: ReturnType<typeof fixture>["events"]) {
	return events.filter(
		({ args, verb }) => args[4] === "work" && verb === "start",
	);
}

function requestsCompletion(event: {
	verb: string;
	input?: Record<string, unknown>;
}) {
	return (
		event.verb === "complete" ||
		(event.verb === "settle" && !!event.input?.complete)
	);
}

function exposeLiveAttempt(f: ReturnType<typeof fixture>) {
	const { attemptId, session } = readReceipt(f.dir);
	const attempt = {
		id: attemptId,
		externalSessionKey: session,
		outcome: null as "expired" | null,
		expiresAt: new Date(Date.now() + 300_000).toISOString(),
		metadata: { dispatchVersion: f.items[0]!.version },
	};
	f.control.history.data = [attempt];
	return attempt;
}

async function stopBeforeFirstTurn(f: ReturnType<typeof fixture>) {
	f.control.uniqueAttempts = true;
	f.control.heartbeatExpiry = true;
	const recall = f.deps.recall!;
	f.deps.recall = async (...args) => {
		// Stop after admission, while the first brief is being prepared.
		runner.stop();
		return recall(...args);
	};
	const runner = f.restart();
	try {
		await runner.tick();
		await runner.drain();
	} finally {
		f.deps.recall = recall;
	}
	exposeLiveAttempt(f);
	return readReceipt(f.dir);
}

it("names the invalid routing file in a single-line CLI error", () => {
	const directory = mkdtempSync(join(tmpdir(), "lane-bad-routing-"));
	dirs.push(directory);
	const path = join(directory, "bad routing.json");
	writeFileSync(path, "{\ninvalid JSON");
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
			"any-local",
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
	expect(lines[0]).toMatch(/JSON/);
}, 30_000);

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

it("exits on SIGTERM while a pickup pass is still running", async () => {
	const directory = mkdtempSync(join(tmpdir(), "lane-stop-"));
	dirs.push(directory);
	const previous = process.env.TEDIX_CONFIG_DIR;
	process.env.TEDIX_CONFIG_DIR = directory;
	const tick = spyOn(WorkRunner.prototype, "tick").mockReturnValue(
		new Promise(() => {}),
	);
	const throughput = spyOn(
		WorkRunner.prototype,
		"reportThroughput",
	).mockImplementation(() => {});
	const stderr = spyOn(process.stderr, "write").mockReturnValue(true);
	const kill = spyOn(process, "kill").mockReturnValue(true);
	const exit = spyOn(process, "exit").mockImplementation(
		(() => {}) as unknown as typeof process.exit,
	);
	const schedule = globalThis.setTimeout;
	const timer = spyOn(globalThis, "setTimeout").mockImplementation(((
		...args: Parameters<typeof setTimeout>
	) => {
		if (args[1] === RUNNER_STOP_DRAIN_MS) args[1] = 1;
		return schedule(...args);
	}) as typeof setTimeout);
	try {
		const running = serveWork(
			["--executor", "codex", ...options.scope],
			async () => undefined,
		);
		await until(() => tick.mock.calls.length === 1);
		process.emit("SIGTERM", "SIGTERM");
		await running;
		expect(exit).toHaveBeenCalledWith(0);
	} finally {
		for (const spy of [tick, throughput, stderr, kill, exit, timer])
			spy.mockRestore();
		if (previous === undefined) delete process.env.TEDIX_CONFIG_DIR;
		else process.env.TEDIX_CONFIG_DIR = previous;
	}
});

it.each([
	["codex", "update"],
	["claude-code", "restart"],
] as const)(
	"pauses %s pickup for %s until runs settle or the deadline passes",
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
		// The folder poll can take 250 ms, longer than until's polling budget.
		const requestHandled = Promise.withResolvers<boolean>();
		const startRequested = WorkRunner.prototype.startRequested;
		const pickup = spyOn(
			WorkRunner.prototype,
			"startRequested",
		).mockImplementation(function (this: WorkRunner, id) {
			const result = startRequested.call(this, id);
			if (id === item(3).id) requestHandled.resolve(result);
			return result;
		});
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
						if (!signal) throw new Error("No dispatcher restart signal");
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
		try {
			await until(() => updateChecks === 2);
			expect(exited).toBe(false);
			const log = join(directory, "dispatcher.log");
			f.items.push({ ...item(3), metadata: { executor } });
			const request = join(dispatchRequestsDirectory(directory), item(3).id);
			writeFileSync(request, "");
			expect(await requestHandled.promise).toBe(false);
			expect(readFileSync(log, "utf8")).toContain('"event":"request-held"');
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
			expect(workStarts(f.events).map(({ args }) => args[6])).toEqual([
				item().id,
			]);
			expect(existsSync(request)).toBe(true);
			expect(readFileSync(join(f.dir, "supervisor.log"), "utf8")).toContain(
				action === "update"
					? "wait ended with unfinished runs"
					: "no active runs left",
			);
		} finally {
			elapsed = 4 * 60_000;
			resumeUpdateCheck.resolve();
			await f.cleanup();
			await running;
			pickup.mockRestore();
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
		const reading = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let blockPickup = false;
		const cli = f.deps.cli!;
		f.deps.cli = async (args, ...rest) => {
			if (args[5] === "list" && blockPickup) {
				reading.resolve();
				await release.promise;
			}
			return cli(args, ...rest);
		};
		const dispatcher = f.restart();
		let pickup: Promise<void> | undefined;
		try {
			await dispatcher.tick();
			await until(() => f.releases.length === 1);
			const started = f.events.find(
				(event) => event.verb === "start" && event.args[4] === "work",
			)!;
			blockPickup = true;
			pickup = dispatcher.tick();
			await reading.promise;
			const offset = f.events.length;
			await f.renewOnce();
			await until(() =>
				f.events
					.slice(offset)
					.some(
						(event) =>
							event.verb === "heartbeat" &&
							event.args[6] === started.args[6] &&
							event.env.TEDIX_AGENT_SESSION === started.env.TEDIX_AGENT_SESSION,
					),
			);
		} finally {
			release.resolve();
			await pickup;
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
			expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(
				state === "settled" ? 0 : 1,
			);
			expect(readReceipt(f.dir)).toMatchObject({
				phase: "settled",
				outcome: "succeeded",
			});
		},
	);
	it("retries every finished run's settlement while other Work is preparing", async () => {
		const f = fixture({ itemCount: 2 });
		// A busy pass can take 20 minutes; one retry per pass let the
		// second run's lease bridge lapse before its turn came.
		for (const work of f.items) {
			saveReceipt(
				f.dir,
				{
					phase: "settling",
					admissionState: "admitted",
					attemptId: `fictional-busy-lane-attempt-${work.id}`,
					session: `codex:busy-lane-session-${work.id}`,
					executorKey: "local-acme",
					repo: f.dir,
					outcome: "succeeded",
					pendingCommitProof: "Finished work",
					laneResult: completedResult(work),
				},
				work,
			);
			// The live Attempt keeps its Work off the ready list.
			work.metadata = { ...work.metadata, laneDispatch: { state: "held" } };
		}
		f.control.history.data = f.items.map((work) => ({
			id: `fictional-busy-lane-attempt-${work.id}`,
			externalSessionKey: `codex:busy-lane-session-${work.id}`,
			expiresAt: new Date(Date.now() + 300_000).toISOString(),
			runtimeState: "running",
			outcome: null,
		}));
		const dispatcher = f.restart();
		// Another Work Item's checkout is still being prepared on this lane.
		dispatcher.preparing.add("fictional-preparing-item");
		await dispatcher.tick();
		await dispatcher.drain();

		expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(2);
		for (const work of f.items)
			expect(readReceipt(f.dir, work)).toMatchObject({
				phase: "settled",
				outcome: "succeeded",
			});
	});
	it("keeps renewing the lease after a settlement write times out", async () => {
		const f = fixture();
		const attemptId = "fictional-timed-out-attempt";
		const session = "codex:timed-out-session";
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
		f.control.settlementError = new Error(
			"External-agent credential exchange timed out.",
		);
		const dispatcher = f.restart();
		try {
			await dispatcher.tick();
			expect(readReceipt(f.dir).phase).toBe("settling");
			const offset = f.events.length;
			await f.renewOnce();
			await until(() =>
				f.events
					.slice(offset)
					.some(
						(e) =>
							e.verb === "heartbeat" && e.env.TEDIX_AGENT_SESSION === session,
					),
			);
		} finally {
			await dispatcher.drain();
		}
	});
	it("clears leftover proof and removes the checkout for already completed Work", async () => {
		const f = fixture();
		const { repo, git } = gitFixture();
		const work = f.items[0]!;
		work.disposition = "completed";
		const run = join(f.dir, "runs", `${work.id}-${work.version}`);
		const checkout = join(run, "repo");
		git(["worktree", "add", "--detach", checkout, "origin/main"]);
		writeFileSync(join(run, "brief.md"), "Saved brief");
		saveReceipt(f.dir, {
			phase: "settled",
			admissionState: "admitted",
			attemptId: "closed-attempt",
			repo: checkout,
			sourceRepo: repo,
			outcome: "succeeded",
			pendingCommitProof: "Finished work",
		});
		f.deps.cleanup = (source, destination, evict, refused) =>
			cleanupLaneWorktree(source, destination, () => false, evict, refused);

		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();

		expect(readReceipt(f.dir).pendingCommitProof).toBeUndefined();
		expect(existsSync(checkout)).toBe(false);
		expect(git(["worktree", "list"])).not.toContain(checkout);
		const archive = join(f.dir, "archive");
		expect(
			readFileSync(join(archive, readdirSync(archive)[0]!, "brief.md"), "utf8"),
		).toBe("Saved brief");
		expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
	});

	it.each([
		{ disposition: "completed", landed: true, removed: true },
		{ disposition: "completed", landed: false, removed: false },
		{ disposition: "accepted", landed: true, removed: false },
	] as const)(
		"keeps the current retry checkout until Work is completed and landed ($disposition, landed=$landed)",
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
			const dispatcher = f.restart();
			dispatcher.maintenance.afterPickup([], new Map());
			await dispatcher.drain();

			expect(existsSync(run)).toBe(!removed);
			expect(existsSync(olderRun)).toBe(!removed);
			expect(existsSync(sibling)).toBe(false);
			if (!removed) {
				expect(existsSync(checkout)).toBe(true);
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
			expect(JSON.parse(readFileSync(sizes, "utf8"))).toEqual({});
		},
	);

	it("retries the recorded numbered checkout when disk drops after preparation", async () => {
		const f = fixture();
		const { id, version } = f.items[0]!;
		const root = join(f.dir, "runs", `${id}-${version}`);
		const prepared = join(root, "repo-123456789");
		mkdirSync(join(root, "repo"), { recursive: true });
		mkdirSync(prepared);
		saveReceipt(f.dir, {
			phase: "deferred",
			admissionState: "not_sent",
			repo: prepared,
			sourceRepo: f.config.repo,
		});
		let available = Number.MAX_SAFE_INTEGER;
		f.deps.freeDiskBytes = () => available;
		const destinations: string[] = [];
		f.deps.provision = (_source, path) => {
			destinations.push(path);
			available = 40_000_000_000;
			return path;
		};
		const dispatcher = f.restart();
		for (let i = 0; i < 2; i++) {
			available = Number.MAX_SAFE_INTEGER;
			await dispatcher.tick();
			await dispatcher.drain();
		}
		expect(workStarts(f.events)).toHaveLength(0);
		expect(destinations).toEqual([prepared, prepared]);
	});

	it("holds a fresh checkout when disk drops below the floor during routing", async () => {
		const f = fixture();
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
		const { dispatcher, control, releases, events, dir } = fixture();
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
			expect(readReceipt(dir)).toMatchObject({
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
			expect(await exited).toEqual([null, "SIGKILL"]);
			releases[0]!();
			await dispatcher.drain();
			expect(readReceipt(dir)).toMatchObject({
				interrupted: true,
				outcome: "expired",
			});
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
			saveReceipt(f.dir, { ...previous, held: true });
			await f.dispatcher.startRequested(work.id);
			await f.dispatcher.drain();
			expect(workStarts(f.events)).toHaveLength(0);
			saveReceipt(f.dir, previous);
			await f.dispatcher.startRequested(work.id);
			await f.dispatcher.drain();
			expect(workStarts(f.events)).toHaveLength(1);
		},
	);
	it.each(["request", "pass"])(
		"keeps its own run when a slower %s chose a tool for the same Work",
		async (slower) => {
			const f = fixture();
			const { dispatcher } = f;
			const work = f.items[0]!;
			const choosing = Promise.withResolvers<void>();
			const chosen = Promise.withResolvers<void>();
			const chooseTool = dispatcher.placement.chooseTool.bind(
				dispatcher.placement,
			);
			let calls = 0;
			dispatcher.placement.chooseTool = async (...args) => {
				const first = ++calls === 1;
				const result = await chooseTool(...args);
				if (first) {
					choosing.resolve();
					await chosen.promise;
				}
				return result;
			};
			const request = () => dispatcher.startRequested(work.id);
			const pass = () => dispatcher.tick();
			const late = slower === "request" ? request() : pass();
			await choosing.promise;
			await (slower === "request" ? pass() : request());
			await until(() => f.releases.length === 1);
			exposeLiveAttempt(f);
			chosen.resolve();
			await late;
			// A refused second start would settle here and drop the entry.
			await new Promise((done) => setTimeout(done, 20));

			await dispatcher.tick();
			expect(dispatcher.running.has(work.id)).toBe(true);
			f.releases[0]!();
			await dispatcher.drain();

			expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).not.toContain(
				"restart-resume",
			);
			expect(f.briefs).toHaveLength(1);
			expect(workStarts(f.events)).toHaveLength(1);
			expect(readReceipt(f.dir)).toMatchObject({
				phase: "settled",
				outcome: "succeeded",
			});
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

			expect(
				workStarts(f.events)
					.map(({ args }) => args[6])
					.sort(),
			).toEqual([rows[0]!.id, rows[1]!.id, rows[4]!.id]);
		},
	);

	it("dispatches ready Work once and preserves each Attempt's fence through settlement", async () => {
		const f = fixture({ itemCount: 3 });
		const { control, deps, events, releases, dir, items } = f;
		control.uniqueAttempts = true;
		const ready = [...items];
		const readyIds = items.map(({ id }) => id);
		const cli = deps.cli!;
		deps.cli = async <T>(...args: Parameters<typeof cli>) => {
			const [command] = args;
			const result = await cli<T>(...args);
			if (command[5] === "settle" && command[6] !== readyIds[0]) {
				throw new Error("Transient settlement failure");
			}
			return result;
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await until(() => releases.length === 3);
		const pickupEvents = events.slice();
		items.push(
			{ ...item(4), projectId: null },
			{ ...item(5), workKind: "legal", accountableOwnerId: null },
			{ ...item(6), startAt: new Date(Date.now() + 60_000).toISOString() },
		);
		await dispatcher.tick();
		const admitted = ready.map((work) => readReceipt(dir, work));
		for (const release of releases) release();
		await dispatcher.drain();
		for (const verb of ["attempts-projection", "readiness-projection"]) {
			expect(
				pickupEvents
					.filter((event) => event.verb === verb)
					.map((event) => event.input?.workItemIds),
			).toEqual([readyIds]);
		}
		const starts = workStarts(events);
		expect(starts.map((event) => event.args[6]).sort()).toEqual(readyIds);
		expect(starts[0]!.input?.metadata).toMatchObject({
			dispatchVersion: ready[0]!.version,
			runnerRulesVersion: 3,
			rulesRevision: 7,
		});
		expect(new Set(admitted.map(({ attemptId }) => attemptId)).size).toBe(3);
		const settlements = events.filter(({ verb }) => verb === "settle");
		expect(settlements.map(({ args }) => args[6]).sort()).toEqual(readyIds);
		for (const [index, work] of ready.entries()) {
			const { attemptId, session } = admitted[index]!;
			const start = starts.find(({ args }) => args[6] === work.id)!;
			const settlement = settlements.find(({ args }) => args[6] === work.id)!;
			expect(session).toMatch(/^codex:/);
			expect(start.env.TEDIX_AGENT_SESSION).toBe(session);
			expect(settlement.env).toMatchObject({
				TEDIX_AGENT_SESSION: session,
				TEDIX_EXTERNAL_AGENT: "local-acme",
			});
			expect(readReceipt(dir, work)).toMatchObject({
				attemptId,
				session,
				outcome: "succeeded",
				phase: index === 0 ? "settled" : "settling",
			});
		}
	});

	it("stops asking to complete once the server refuses this Attempt", async () => {
		const f = fixture();
		const { dispatcher, control, events, releases, dir } = f;
		control.settlementError = new CliReadError(
			'Tedix CLI read failed (exit 2): {"message":"MCP tool error: FORBIDDEN: Work Item completion requires its owner or steward"}',
		);
		await runTurn(f);
		saveReceipt(dir, { ...readReceipt(dir), completionRetryAt: 0 });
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
		expect(holds[0]!.input).toMatchObject({
			expectedWorkItemVersion: 2,
			laneDispatch: {
				state: "held",
				note: expect.stringContaining("FORBIDDEN"),
			},
		});
		expect(holds[0]!.env.TEDIX_AGENT_SESSION).toBeUndefined();
		const requests = events.filter((e) => e.verb === "interaction-create");
		expect(requests).toHaveLength(1);
		expect(requests[0]!.input).toMatchObject({
			workItemId: item().id,
			requestedFrom: { type: "user", id: "fictional-owner" },
		});
	});
	it("keeps the result and stops settling when the revised Work stays open", async () => {
		const f = fixture();
		const work = f.items[0]!;
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(...args: Parameters<typeof cli>) => {
			const result = await cli<T>(...args);
			if (args[0][5] !== "settle") return result;
			const { attemptId, session } = readReceipt(f.dir, work);
			return {
				workItem: {
					...work,
					version: work.version + 1,
					disposition: "accepted",
					handedInAt: null,
				},
				attempt: {
					id: attemptId,
					externalSessionKey: session,
					outcome: "succeeded",
					finishedAt: new Date().toISOString(),
				},
			} as T;
		};
		await runTurn(f);
		expect(readReceipt(f.dir, work)).toMatchObject({
			phase: "settled",
			outcome: "succeeded",
			completionPending: false,
			laneResult: completedResult(work),
		});
		expect(f.events.filter(requestsCompletion)).toHaveLength(1);
	});
	it("does not resend a refused closeout for the same revision", async () => {
		const f = fixture();
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(...args: Parameters<typeof cli>) => {
			const result = await cli<T>(...args);
			const [command] = args;
			if (command[5] === "settle" && JSON.parse(command.at(-1)!).complete)
				throw new CliReadError(
					"CONFLICT: Work changed before closeout.",
					"CONFLICT",
					409,
				);
			return result;
		};
		await runTurn(f, () => {
			exposeLiveAttempt(f);
		});
		expect(f.events.filter(requestsCompletion)).toHaveLength(1);
		expect(f.events.filter(({ verb }) => verb === "settle")).toHaveLength(2);
		expect(readReceipt(f.dir)).toMatchObject({
			phase: "settled",
			refusedCloseoutVersion: f.items[0]!.version,
			completionPending: false,
		});
	});
	it.each([
		{
			executor: "codex",
			firstReply:
				"The type-check is still running; I'll continue when it reports back.",
			corrected: true,
			outcome: "succeeded",
		},
		{
			executor: "claude-code",
			firstReply: "TEDIX_LANE_RESULT {",
			corrected: false,
			outcome: "failed",
		},
	] as const)(
		"gives $executor one correction turn and settles $outcome",
		async ({ executor, firstReply, corrected, outcome }) => {
			const f = fixture({ executor });
			f.control.declareCompleted = false;
			f.control.finalMessage = firstReply;
			const sessions: string[] = [];
			f.control.duringTurn = (session) => {
				sessions.push(session);
			};
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			f.releases[0]!();
			await until(() => f.releases.length === 2);
			try {
				if (corrected)
					expect(f.briefs[1]).toContain("wait for it in the foreground");
				expect(f.events.some((event) => event.verb === "settle")).toBe(false);
				f.control.declareCompleted = corrected;
				f.control.finalMessage = corrected
					? "Type-check passed."
					: "Still unverified.";
			} finally {
				f.control.releaseTurnsImmediately = true;
				f.releases[1]!();
				await f.dispatcher.drain();
			}
			expect(f.briefs).toHaveLength(2);
			expect(new Set(sessions).size).toBe(1);
			const settle = f.events.find((event) => event.verb === "settle")!;
			expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe(outcome);
			if (!corrected) expect(f.events.some(requestsCompletion)).toBe(false);
		},
	);
	it("asks a live Check once, in the same session, for evidence settlement can record", async () => {
		const f = fixture({ executor: "claude-code" });
		const work = f.items[0]!;
		work.metadata = {
			...work.metadata,
			reviewStep: "check",
			reviewVersion: `commits ${"a".repeat(40)}`,
			liveReviewSurface: "os",
		};
		const verdict = (evidence: string) =>
			`TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(work), outcome: "review_verdict", verdict: "pass", evidence })}`;
		const observed =
			"Action: read the ledger row; Observed: Verified from owner evidence: the owner's test turn completed";
		f.control.declareCompleted = false;
		f.control.finalMessage = verdict(`Live (short SHA); ${observed}`);
		await f.dispatcher.tick();
		await until(() => f.releases.length === 1);
		f.releases[0]!();
		await until(() => f.releases.length === 2);
		f.control.finalMessage = verdict(`Live ${"b".repeat(40)}; ${observed}`);
		f.control.releaseTurnsImmediately = true;
		f.releases[1]!();
		await f.dispatcher.drain();
		expect(f.briefs).toHaveLength(2);
		expect(f.briefs[1]).toContain("No verdict can be recorded");
		const settle = f.events.find((event) => event.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("succeeded");
		expect(readReceipt(f.dir, work).laneResult).toMatchObject({
			evidence: `Live ${"b".repeat(40)}; ${observed}`,
			coversVersion: `commits ${"a".repeat(40)}`,
		});
	});
	it.each([
		["completion for another Work Item", { workItemId: item(2).id }],
		[
			"unconfirmed landing without a commit",
			{
				outcome: "landed_unverified",
				unverified: "The deploy could not be read",
			},
		],
	])("rejects %s without requesting completion", async (_claim, result) => {
		const f = fixture();
		f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), ...result })}`;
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
				saveReceipt(f.dir, {
					phase: "settled",
					admissionState: "admitted",
					attemptId: "prior-failed-attempt",
					outcome: "failed",
					laneResult,
				});
			const restarted = f.restart();
			await restarted.tick();
			await restarted.drain();
			expect(workStarts(f.events)).toHaveLength(1);
			expect(f.events.filter((event) => event.verb === "edit")).toHaveLength(0);
		},
	);
	// A tedi's `tedix` commands go to the owner for approval, so a brief that
	// tells it to run one stops finished work there.
	it("tells a tedi to check Work rules with its own tool and others with the CLI", async () => {
		const brief = async (executor: "tedi" | "codex") => {
			const f = fixture({ executor });
			Object.assign(f.items[0]!, {
				workKind: "coding",
				executorType: "external_agent",
				executorId: executor,
			});
			let text = "";
			f.deps.recall = async (brief) => {
				// The brief is complete; stop before a turn adopts a workspace.
				text = brief;
				runner.stop();
				return { brief, recall: "", recallStatus: "none" };
			};
			const runner = f.restart();
			runner.offers.tediStatus = () => ({ available: true });
			await runner.tick();
			await runner.drain();
			return text;
		};
		const tedi = await brief("tedi");
		expect(tedi).toContain("`match_work_rules`");
		expect(tedi).toContain("attemptEvidence");
		expect(tedi).not.toContain("submit-evidence");
		expect(tedi).not.toContain("--evidence-kind");
		expect(tedi).not.toContain("tedix work");
		expect(tedi).not.toContain("CLI command work wait");
		const codex = await brief("codex");
		expect(codex).toContain(`tedix work rules ${item().id} --changes-from /`);
		expect(codex).not.toContain("match_work_rules");
	});
	it("does not use skill revision evidence from another Attempt", async () => {
		const f = fixture();
		const { items, control, events } = f;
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
		await runTurn(f);
		const settlement = events.find((event) => event.verb === "settle")!.args;
		expect(settlement[settlement.indexOf("--outcome") + 1]).toBe("failed");
		expect(events.some((event) => event.verb === "status")).toBe(false);
	});
	it.each([
		{
			claimKey: "delivery",
			kind: "cms_theme_commit",
			uri: `tedix://cms/theme-commits/${"a".repeat(40)}/receipts/tac-example`,
		},
		{
			claimKey: "delivery",
			kind: "skill_revision",
			uri: "tedix://skills/66666666-6666-4666-8666-666666666666/revisions/139/runs/44444444-4444-4444-8444-444444444444",
		},
		{
			claimKey: "verification",
			kind: "test_report",
			uri: "https://example.com/reports/live",
		},
	])(
		"submits declared $kind under the admitted Attempt before settlement",
		async (declaration) => {
			const f = fixture();
			f.items[0]!.workKind = "coding";
			const existing = declaration.claimKey === "verification";
			f.control.finalMessage = `TEDIX_LANE_RESULT ${JSON.stringify({
				...completedResult(),
				...(existing ? { existingCommits: ["b".repeat(40)] } : {}),
				attemptEvidence: declaration,
			})}`;
			f.deps.existingCommits = async () => undefined;
			f.deps.landedDeployments = async () => [];
			const cli = f.deps.cli!;
			const evidenceId = "55555555-5555-4555-8555-555555555555";
			let submissions = 0;
			f.deps.cli = async <T>(...args: Parameters<typeof cli>) => {
				const [command, env] = args;
				if (command[5] !== "submit-evidence") return cli<T>(...args);
				submissions++;
				const receipt = readReceipt(f.dir);
				expect(env).toMatchObject({
					TEDIX_CLI_COMPONENT: "dispatcher",
					TEDIX_AGENT_SESSION: receipt.session,
					TEDIX_EXTERNAL_AGENT: receipt.executorKey,
				});
				const value = (flag: string) => command[command.indexOf(flag) + 1]!;
				expect(JSON.parse(value("--input"))).toEqual({
					attemptId: receipt.attemptId,
				});
				expect(JSON.parse(value("--evidence-metadata"))).toEqual({
					source: "lane_result",
				});
				const row = {
					id: evidenceId,
					attemptId: receipt.attemptId,
					claimKey: value("--claim-key"),
					kind: value("--evidence-kind"),
					uri: value("--evidence"),
				};
				expect(row).toMatchObject(declaration);
				f.control.evidence.data.push(row);
				return row as T;
			};
			await runTurn(f, () => exposeLiveAttempt(f));
			expect(submissions).toBe(1);
			const settlement = f.events.find((event) => event.verb === "settle")!;
			expect(settlement.args[settlement.args.indexOf("--outcome") + 1]).toBe(
				"succeeded",
			);
			expect(settlement.input).toMatchObject({
				settlement: existing
					? { mode: "existing_commits", commitShas: ["b".repeat(40)] }
					: { mode: declaration.kind, evidenceId },
				metadata: {
					laneResult: {
						attemptEvidence: declaration,
						evidenceRefs: [evidenceId],
					},
				},
			});
		},
	);
	it.each([
		{
			kind: "cms_theme_commit",
			uri: `tedix://cms/theme-commits/${"a".repeat(40)}/receipts/tac-example`,
			target: {},
		},
		{
			kind: "skill_revision",
			uri: "tedix://skills/66666666-6666-4666-8666-666666666666/revisions/139/runs/44444444-4444-4444-8444-444444444444",
			target: {
				skillId: "66666666-6666-4666-8666-666666666666",
				skillRevision: 139,
				skillRunId: "44444444-4444-4444-8444-444444444444",
			},
		},
	])(
		"settles coding Work on $kind evidence and fails it when the server refuses the proof",
		async ({ kind, uri, target }) => {
			const evidence = {
				id: "55555555-5555-4555-8555-555555555555",
				attemptId: "fictional-attempt",
				kind,
				uri,
			};
			const settles = async (refusal?: Error) => {
				const f = fixture();
				f.items[0]!.workKind = "coding";
				f.control.evidence.data = [evidence];
				f.control.settlementError = refusal;
				await runTurn(f);
				return f.events
					.filter((event) => event.verb === "settle")
					.map(({ args, input }) => ({
						outcome: args[args.indexOf("--outcome") + 1],
						settlement: input?.settlement,
					}));
			};
			const proven = {
				outcome: "succeeded",
				settlement: {
					mode: kind,
					evidenceId: evidence.id,
					evidenceUri: uri,
					...target,
				},
			};
			expect(await settles()).toEqual([proven]);
			expect(
				await settles(new CliReadError("NOT_READY: The proof is refused.")),
			).toEqual([proven, { outcome: "failed", settlement: undefined }]);
			// Left retained, this refusal let the Attempt expire with no reason.
			expect(
				await settles(
					new CliReadError(
						"MCP tool error: FORBIDDEN: Recovered commits require custody",
						"FORBIDDEN",
						403,
					),
				),
			).toContainEqual({ outcome: "failed", settlement: undefined });
		},
	);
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
		try {
			await dispatcher.tick();
			await preparing.promise;
			f.items[0]!.version = 3;
			await dispatcher.tick();
		} finally {
			gate.resolve();
		}
		await dispatcher.drain();
		expect(workStarts(f.events)).toHaveLength(0);
		expect(f.events.some((e) => e.verb === "settle")).toBe(false);
		expect(readReceipt(f.dir)).toMatchObject({
			phase: "deferred",
			admissionState: "not_sent",
		});
		await dispatcher.tick();
		await dispatcher.drain();
		const starts = workStarts(f.events);
		expect(starts).toHaveLength(1);
		expect(starts[0]!.input?.metadata).toMatchObject({ dispatchVersion: 3 });
	});
	it("reuses a prepared worktree after the runner stops before admission", async () => {
		const f = fixture();
		const { repo: source, git } = gitFixture();
		f.config.repo = source;
		f.control.releaseTurnsImmediately = true;
		f.deps.provision = provisionLaneWorktree;
		f.deps.cleanup = (source, repo, evict, refused) =>
			cleanupLaneWorktree(source, repo, () => false, evict, refused);
		const install = f.deps.installDependencies!;
		f.deps.installDependencies = async (repo) => {
			runner.stop();
			await install(repo);
		};
		const runner = f.restart();
		await runner.tick();
		await runner.drain();

		const saved = readReceipt(f.dir);
		expect(saved).toMatchObject({
			phase: "deferred",
			outcome: "cancelled",
			admissionState: "not_sent",
		});
		expect(workStarts(f.events)).toHaveLength(0);
		expect(runFolderSettled(dirname(saved.repo))).toBe(false);
		expect(runFolderSettled(dirname(saved.repo), true)).toBe(true);
		const registration = git(["rev-parse", "--absolute-git-dir"], saved.repo);

		f.deps.installDependencies = install;
		const registrations: string[] = [];
		f.deps.provision = async (...args) => {
			const repo = await provisionLaneWorktree(...args);
			registrations.push(git(["rev-parse", "--absolute-git-dir"], repo));
			return repo;
		};
		const replacement = f.restart();
		await replacement.tick();
		await replacement.drain();

		expect(workStarts(f.events)).toHaveLength(1);
		expect(registrations).toEqual([registration]);
		expect(readReceipt(f.dir).repo).toBe(saved.repo);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			`Continues in the earlier checkout ${saved.repo} prepared before admission`,
		);
	});
	it("protects the run folder during preparation and restores it before writing the first brief", async () => {
		const f = fixture();
		f.control.releaseTurnsImmediately = true;
		const { id, version } = f.items[0]!;
		const directory = join(f.dir, "runs", `${id}-${version}`);
		const recall = f.deps.recall!;
		let retentionWasBlocked = false;
		f.deps.recall = async (...args) => {
			const lock = tryRunFolderLock(f.dir, id);
			retentionWasBlocked = !lock;
			lock?.release();
			// The fixture has no checkout on disk. Simulate the empty run
			// folder disappearing while the first brief is being prepared.
			rmdirSync(directory);
			return recall(...args);
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		expect(retentionWasBlocked).toBe(true);
		expect(f.briefs).toHaveLength(1);
	});
	it("hands an admitted Attempt and its checkout to the replacement for its first turn", async () => {
		const f = fixture();
		f.control.cleanupRemoves = true;
		const checkouts: string[] = [];
		f.deps.provision = (_source, destination) => {
			checkouts.push(destination);
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		const saved = await stopBeforeFirstTurn(f);
		expect(f.releases).toHaveLength(0);
		expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(0);
		expect(saved).toMatchObject({
			phase: "admitted",
			admissionState: "admitted",
			firstTurnPending: true,
		});
		expect(existsSync(saved.repo)).toBe(true);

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
		expect(workStarts(f.events)).toHaveLength(1);
		expect(checkouts).toEqual([saved.repo]);
		expect(f.control.threadSessions.at(-1)).toBe(saved.session.split(":")[1]);
		expect(f.briefs[0]).toContain(`already holds Attempt ${saved.attemptId}`);
		expect(f.briefs[0]).toContain(saved.repo);
		expect(readReceipt(f.dir).firstTurnPending).toBeUndefined();
		f.releases[0]!();
		await replacement.drain();
		expect(f.events.filter((e) => e.verb === "settle")).toHaveLength(1);
	});
	it("opens a T3 session beside the install but admits nothing when the install fails", async () => {
		const f = fixture({ executor: "t3" });
		f.items[0]!.metadata = {
			executor: "t3",
			laneDispatch: { executor: "t3", model: "claudeAgent/test" },
		};
		f.control.releaseTurnsImmediately = true;
		f.deps.t3Probe = async () => ({
			environmentId: "test",
			capabilities: [],
			providers: [
				{
					id: "claudeAgent",
					available: true,
					models: [{ id: "test" }],
					headroom: () => 90,
				},
			],
		});
		f.deps.prepareHostedSession = async () => ({
			thread: { id: "thread-1", cliVersion: "0.1.17" },
			model: "test",
			modelProvider: "claudeAgent",
			openSession: async () => {
				throw new Error("Use the simulated launcher");
			},
		});
		const opened = Promise.withResolvers<void>();
		const prepare = f.deps.prepareHostedSession!;
		f.deps.prepareHostedSession = async (...args) => {
			opened.resolve();
			return prepare(...args);
		};
		// Fails only once the session is open, so a serial start would hang.
		f.deps.installDependencies = async () => {
			await opened.promise;
			throw new Error("Install failed");
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		expect(workStarts(f.events)).toHaveLength(0);
		expect(readReceipt(f.dir)).toMatchObject({
			phase: "deferred",
			admissionState: "not_sent",
			preparationFailure: { message: "Error: Install failed" },
		});
	});
	it("resumes an undelivered first turn with its full brief", async () => {
		const f = fixture({ executor: "t3" });
		f.items[0]!.metadata = {
			executor: "t3",
			laneDispatch: { executor: "t3", model: "claudeAgent/test" },
		};
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		f.control.releaseTurnsImmediately = true;
		f.deps.t3Probe = async () => ({
			environmentId: "test",
			capabilities: [],
			providers: [
				{
					id: "claudeAgent",
					available: true,
					models: [{ id: "test" }],
					headroom: () => 90,
				},
			],
		});
		f.deps.prepareHostedSession = async () => ({
			thread: { id: "thread-1", cliVersion: "0.1.17" },
			model: "test",
			modelProvider: "claudeAgent",
			openSession: async () => {
				throw new Error("Use the simulated launcher");
			},
		});
		const launch = f.deps.launch!;
		const turns: Array<LaneSessionDelivery | undefined> = [];
		f.deps.launch = async (args, deps) => {
			turns.push(deps?.managedSession);
			if (turns.length === 1) {
				f.briefs.push(readFileSync(args[args.indexOf("--brief") + 1]!, "utf8"));
				deps!.managedSession!.checkpoint!({ marker: "first" });
				throw new AgentTurnUnconfirmedError("send timed out");
			}
			deps!.managedSession!.checkpoint!({ marker: "first", turnId: "run-1" });
			return launch(args, deps);
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		exposeLiveAttempt(f);
		const replacement = f.restart();
		await replacement.tick();
		await until(() => turns.length === 2);
		await replacement.drain();
		expect(turns[1]).toMatchObject({
			pending: { marker: "first" },
			resendAbsent: true,
		});
		expect(f.briefs).toHaveLength(2);
		expect(f.briefs[1]).toBe(f.briefs[0]!);
		expect(readReceipt(f.dir).firstTurnPending).toBeUndefined();
	});
	it("collects the result of a finished T3 thread while its model is paused", async () => {
		const f = fixture({ executor: "t3" });
		f.items[0]!.metadata = {
			executor: "t3",
			laneDispatch: { executor: "t3", model: "claudeAgent/test" },
		};
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		f.control.releaseTurnsImmediately = true;
		f.deps.t3Probe = async () => ({
			environmentId: "test",
			capabilities: [],
			providers: [
				{
					id: "claudeAgent",
					available: true,
					models: [{ id: "test" }],
					headroom: () => 90,
				},
			],
		});
		f.deps.prepareHostedSession = async () => ({
			thread: { id: "thread-1", cliVersion: "0.1.17" },
			model: "test",
			modelProvider: "claudeAgent",
			openSession: async () => {
				throw new Error("Use the simulated launcher");
			},
		});
		const launch = f.deps.launch!;
		const turns: Array<LaneSessionDelivery | undefined> = [];
		f.deps.launch = async (args, deps) => {
			turns.push(deps?.managedSession);
			if (turns.length === 1) {
				deps!.managedSession!.checkpoint!({ marker: "first", turnId: "run-1" });
				throw new AgentTurnUnconfirmedError("runner stopped");
			}
			return launch(args, deps);
		};
		const dispatcher = f.restart();
		await dispatcher.tick();
		await dispatcher.drain();
		const { routing } = readReceipt(f.dir);
		for (const failedAttempt of ["prior-one", "prior-two"])
			recordRouteResult(
				f.dir,
				{
					itemId: item().id,
					version: item().version,
					phase: "settled",
					attemptId: failedAttempt,
					outcome: "failed",
					routing,
					failure: {
						source: "runner",
						category: "runner_error",
						step: "execution",
					},
				},
				Date.now(),
			);
		expect(
			dispatcher.offers.routeBackoff(item(), "t3", "claudeAgent/test"),
		).toContain("infrastructure backoff");
		exposeLiveAttempt(f);
		const replacement = f.restart();
		await replacement.tick();
		await until(() => turns.length === 2);
		await replacement.drain();
		expect(turns[1]).toMatchObject({
			pending: { marker: "first", turnId: "run-1" },
		});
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
			for (const minutes of [0, 60]) {
				clock.mockReturnValue(now + minutes * 60_000);
				await poll();
			}
			expect(reads()).toEqual([[held.id, other.id], [other.id]]);
			expect(workStarts(events)).toHaveLength(0);

			held.version++;
			await poll();
			await poll();
			expect(reads().slice(-2)).toEqual([[held.id, other.id], [other.id]]);

			held.attemptGrantCount++;
			control.projectionReadiness.delete(held.id);
			await poll();
			expect(workStarts(events).map(({ args }) => args[6])).toEqual([held.id]);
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

	it("renews a run the previous runner left before its first pass reads finish", async () => {
		const f = fixture();
		saveReceipt(f.dir, {
			phase: "running",
			admissionState: "admitted",
			attemptId: "fictional-left-attempt",
			session: "codex:left-session",
			executorKey: "local-acme",
			repo: f.dir,
		});
		exposeLiveAttempt(f);
		const blocked = Promise.withResolvers<void>();
		f.deps.budgets = async () => {
			await blocked.promise;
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
		} finally {
			blocked.resolve();
			await tick;
		}
	});
	it("keeps a restarted Attempt admitted while its configured route is in backoff", async () => {
		const f = fixture();
		const attemptId = "fictional-left-attempt";
		const routing = { executor: "codex", configuredModel: "example/resume" };
		saveReceipt(f.dir, {
			phase: "admitted",
			admissionState: "admitted",
			attemptId,
			session: "codex:left-session",
			executorKey: "local-acme",
			repo: f.dir,
			routing,
		});
		exposeLiveAttempt(f);
		const now = Date.now();
		for (const failedAttempt of ["prior-one", "prior-two"]) {
			recordRouteResult(
				f.dir,
				{
					itemId: item().id,
					version: item().version,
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
		f.control.releaseTurnsImmediately = true;
		const runner = f.restart();
		await runner.tick();
		await runner.drain();
		expect(f.briefs).toHaveLength(0);
		expect(readFileSync(join(f.dir, "dispatcher.log"), "utf8")).toContain(
			'"event":"restart-resume-paused"',
		);
		expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
		expect(readReceipt(f.dir)).toMatchObject({ phase: "admitted", attemptId });
	});

	it("resumes a left run again after a network fault stops its preparation", async () => {
		const f = fixture();
		const attemptId = "fictional-left-attempt";
		const repo = join(f.dir, "repo");
		mkdirSync(repo);
		saveReceipt(f.dir, {
			phase: "admitted",
			admissionState: "admitted",
			attemptId,
			session: "codex:left-session",
			executorKey: "local-acme",
			repo,
		});
		exposeLiveAttempt(f);
		const cli = f.deps.cli!;
		let faults = 1;
		f.deps.cli = (async (args, env, ...rest) => {
			// The session registration is sent once, without a read retry.
			if (args[4] === "agent" && args[5] === "start" && faults-- > 0)
				throw new Error(
					"ECONNRESET: The socket connection was closed unexpectedly.",
				);
			return cli(args, env, ...rest);
		}) as typeof cli;
		f.deps.turnEndRetryMs = () => 0;
		f.control.uniqueAttempts = true;
		f.control.heartbeatExpiry = true;
		f.control.releaseTurnsImmediately = true;
		const runner = f.restart();
		await runner.tick();
		await runner.drain();
		expect(f.briefs).toHaveLength(0);
		expect(f.events.some(({ verb }) => verb === "settle")).toBe(false);
		expect(readReceipt(f.dir)).toMatchObject({ phase: "admitted", attemptId });

		await runner.tick();
		await runner.drain();
		expect(f.briefs).toHaveLength(1);
		expect(readReceipt(f.dir)).toMatchObject({ attemptId });
		expect(readReceipt(f.dir).outcome).not.toBe("failed");
	});

	it("keeps a run that lost its runner during an approval wait resumable", async () => {
		const f = fixture();
		const approvalWait = {
			id: "55555555-5555-4555-8555-555555555555",
			expiresAt: new Date(Date.now() + 60_000).toISOString(),
		};
		saveReceipt(f.dir, {
			phase: "running",
			admissionState: "admitted",
			attemptId: "fictional-waiting-attempt",
			session: "codex:waiting-session",
			executorKey: "local-acme",
			repo: f.dir,
			approvalWait,
		});
		exposeLiveAttempt(f);
		const runner = f.restart();
		await runner.tick();
		await runner.drain();
		const settle = f.events.find(({ verb }) => verb === "settle")!.args;
		expect(settle[settle.indexOf("--outcome") + 1]).toBe("cancelled");
		expect(readReceipt(f.dir)).toMatchObject({
			phase: "deferred",
			outcome: "cancelled",
			session: "codex:waiting-session",
			approvalWait,
		});
	});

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

	it.each(["missing session", "model change"] as const)(
		"re-admits a restarted run after a %s in the same checkout, with its commits",
		async (cause) => {
			const f = fixture({
				executor: cause === "missing session" ? "codex" : "opencode",
			});
			const { repo: source, git } = gitFixture();
			const provision = spyOn(f.deps, "provision").mockImplementation(
				(_source, destination) => provisionLaneWorktree(source, destination),
			);
			f.deps.baseCommit = (repo) => git(["rev-parse", "HEAD"], repo);
			const saved = await stopBeforeFirstTurn(f);
			writeFileSync(join(saved.repo, "change.txt"), "work\n");
			git(["add", "change.txt"], saved.repo);
			git(
				["-c", "commit.gpgsign=false", "commit", "-m", "Work before restart"],
				saved.repo,
			);
			const retainedCommit = git(["rev-parse", "HEAD"], saved.repo);

			const thread = f.deps.thread!;
			if (cause === "missing session") {
				f.deps.thread = async (...args) => {
					if (args[3]) throw new Error("Provider session not found");
					return thread(...args);
				};
			} else {
				f.control.history.data[0]!.metadata = {
					dispatchVersion: 2,
					harnessVersion: "1.2.3",
				};
				const cli = f.deps.cli!;
				f.deps.cli = async (args, env) => {
					if (
						args[4] === "agent" &&
						args[5] === "start" &&
						env.TEDIX_AGENT_SESSION === saved.session
					)
						throw new CliReadError(
							"A session key is immutable: model changed",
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
				expect(provision).toHaveBeenCalledTimes(1);
				expect(git(["rev-parse", "HEAD"], retried.repo)).toBe(retainedCommit);
				expect(f.briefs[0]).toContain(
					`Reuse the retained worktree ${saved.repo}`,
				);
				expect(f.briefs[0]).toContain("Work before restart");
			} finally {
				f.releases[0]!();
				await replacement.drain();
			}
		},
	);

	describe("a tedi's run", () => {
		const oldAttempt = "99999999-9999-4999-8999-999999999999";
		const oldWorkspace = machineAttemptWorkspace(oldAttempt);
		const session = "tedi:44444444-4444-4444-8444-444444444444";

		/** A run the previous runner left in a checkout with unfinished files. */
		async function leftRun(executor: "tedi" | "codex" = "tedi") {
			const f = fixture({ executor });
			const config = mkdtempSync(join(tmpdir(), "lane-config-"));
			dirs.push(config);
			const { repo: source, git } = gitFixture();
			f.config.repo = source;
			f.deps.provision = provisionLaneWorktree;
			f.deps.baseCommit = (repo) => git(["rev-parse", "HEAD"], repo);
			f.deps.hasRepository = (repo) => existsSync(join(repo, ".git"));
			f.control.uniqueAttempts = true;
			f.control.heartbeatExpiry = true;
			const cli = f.deps.cli!;
			f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
				const reply = await cli<T>(args, env);
				// A tedi's workspace is named after its Attempt's UUID.
				if (args[4] === "work" && args[5] === "start")
					(reply as { attempt: { id: string } }).attempt.id = randomUUID();
				return reply;
			};
			const work = f.items[0]!;
			Object.assign(work, {
				workKind: "coding",
				executorType: "external_agent",
				executorId: executor,
			});
			const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
			await provisionLaneWorktree(source, repo);
			writeFileSync(join(repo, "unfinished.txt"), "unfinished\n");
			writeFileSync(join(dirname(repo), "brief.txt"), "The first brief");
			await markOwnCheckout(git(["rev-parse", "--absolute-git-dir"], repo));
			await adoptMachineWorkspace(config, repo, oldWorkspace);
			const registration = {
				attemptId: oldAttempt,
				workItemId: work.id,
				session,
				checkout: realpathSync(repo),
				expiresAt: Date.now() + 60_000,
			};
			await registerAttemptCheckout(config, registration);
			saveReceipt(f.dir, {
				phase: "running",
				admissionState: "admitted",
				attemptId: oldAttempt,
				session,
				executorKey: "local-acme",
				model: "cto",
				routing: { executor: "tedi", configuredModel: "cto" },
				repo,
				sourceRepo: source,
				baseCommit: git(["rev-parse", "HEAD"], repo),
				tediTurn: { followUpTurns: 0, workspace: oldWorkspace },
			});
			const attempt = {
				id: oldAttempt,
				externalSessionKey: session,
				outcome: null as string | null,
				expiresAt: new Date(Date.now() + 300_000).toISOString(),
				metadata: { dispatchVersion: work.version, harnessVersion: "1.2.2" },
			};
			f.control.history.data = [attempt];
			const start = () => {
				const before = process.env.TEDIX_CONFIG_DIR;
				process.env.TEDIX_CONFIG_DIR = config;
				try {
					const runner = f.restart();
					runner.offers.tediStatus = () => ({ available: true });
					return runner;
				} finally {
					if (before === undefined) delete process.env.TEDIX_CONFIG_DIR;
					else process.env.TEDIX_CONFIG_DIR = before;
				}
			};
			/** The run ended without a result, as a lost session settles. */
			const lose = () => {
				attempt.outcome = "expired";
				saveReceipt(f.dir, {
					...readReceipt(f.dir),
					phase: "deferred",
					outcome: "expired",
					interrupted: true,
				});
			};
			const log = () => readFileSync(join(f.dir, "dispatcher.log"), "utf8");
			return { f, git, source, repo, config, registration, start, lose, log };
		}

		it("goes on under the same Attempt when the runner restarts on a new CLI", async () => {
			const { f, repo, config, registration, start, log } = await leftRun();
			const file = join(
				config,
				"machine-workspaces",
				oldWorkspace,
				"attempt.json",
			);
			const identityFolders: Array<string | undefined> = [];
			f.deps.waitForIdentity = async (_pid, _session, folder) => {
				identityFolders.push(folder);
				return undefined;
			};
			// The first pass reads for minutes; the tedi works on meanwhile.
			const blocked = Promise.withResolvers<void>();
			f.deps.budgets = async () => {
				await blocked.promise;
				return {};
			};
			const runner = start();
			const tick = runner.tick();
			try {
				await until(
					() =>
						JSON.parse(readFileSync(file, "utf8")).expiresAt >
						registration.expiresAt,
					1_000,
				);
			} finally {
				blocked.resolve();
			}
			await tick;
			await until(() => f.releases.length === 1, 1_000);
			const registered = f.events.find(
				({ args, verb }) => args[4] === "agent" && verb === "start",
			)!.args;
			expect(
				registered[registered.indexOf("--agent-harness-version") + 1],
			).toBe("1.2.2");
			expect(readReceipt(f.dir)).toMatchObject({
				attemptId: oldAttempt,
				session,
				repo,
			});
			expect(workStarts(f.events)).toHaveLength(0);
			expect(log()).not.toContain("restart-session-lost");
			// The process starts outside the checkout; its identity must match.
			expect(identityFolders).toEqual([dirname(repo)]);
			// Losing contact with the tedi is not a failure of its task.
			f.control.exitCode = CONTACT_LOST_EXIT;
			f.control.telemetryOutcome = "failed";
			f.control.finalMessage = "Lost contact with Tedi turn run-1";
			f.releases[0]!();
			await runner.drain();
			expect(readReceipt(f.dir)).toMatchObject({
				outcome: "failed",
				failure: { category: "transport_interrupted", source: "runner" },
			});
		});

		it("gets its uncommitted files back in the same checkout after a lost run", async () => {
			const { f, git, repo, config, start, lose, log } = await leftRun();
			lose();
			const runner = start();
			await runner.tick();
			await until(() => f.releases.length === 1, 1_000);
			const receipt = readReceipt(f.dir);
			expect(receipt.attemptId).not.toBe(oldAttempt);
			expect(receipt.repo).toBe(repo);
			expect(readFileSync(join(repo, "unfinished.txt"), "utf8")).toBe(
				"unfinished\n",
			);
			expect(f.briefs[0]).toContain(`Reuse the retained worktree ${repo}`);
			expect(f.briefs[0]).toContain("git status --short --untracked-files=all");
			expect(log()).toContain(`Continues in the earlier checkout ${repo}`);
			// Nothing the lost turn left running can still write there.
			expect(existsSync(join(config, "machine-workspaces", oldWorkspace))).toBe(
				false,
			);
			expect(
				git(["show", `refs/lane-evicted/${item().id}-2/repo:unfinished.txt`]),
			).toBe("unfinished");
			f.releases[0]!();
			await runner.drain();
		});

		it("names the saved files to another agent, also after its receipt moved on", async () => {
			const { f, git, repo, start, lose, log } = await leftRun("codex");
			lose();
			const ref = `refs/lane-evicted/${item().id}-2/repo`;
			f.control.releaseTurnsImmediately = true;
			const runner = start();
			await runner.tick();
			await runner.drain();
			const next = readReceipt(f.dir);
			expect(next.repo).not.toBe(repo);
			expect(f.briefs[0]).toContain(
				`${ref} (commit ${git(["rev-parse", ref])})`,
			);
			const command = `git diff origin/main...${git(["rev-parse", ref])}`;
			expect(f.briefs[0]).toContain(command);
			expect(git(command.split(" ").slice(1), next.repo)).toContain(
				"+unfinished",
			);
			expect(existsSync(join(next.repo!, "unfinished.txt"))).toBe(false);
			expect(git(["show", `${ref}:unfinished.txt`])).toBe("unfinished");
			expect(git(["status", "--porcelain"], repo)).toBe("?? unfinished.txt");
			expect(log()).toContain(`Uses the new checkout ${next.repo}`);

			// The receipt now names the second checkout only.
			f.control.history.data = [
				{
					id: next.attemptId,
					externalSessionKey: next.session,
					outcome: "failed",
					metadata: { dispatchVersion: 2 },
				},
				...f.control.history.data,
			];
			saveReceipt(f.dir, { ...next, phase: "deferred", outcome: "failed" });
			const later = start();
			await later.tick();
			await later.drain();
			expect(f.briefs).toHaveLength(2);
			expect(f.briefs[1]).toContain(ref);
		});

		it.each([
			["its own revision's folder", 5, 6],
			["an older revision's folder", 2, 6],
			["the folder of the next run", 5, 5],
		] as const)(
			"names the last run's removed checkout before older ones saved again (%s)",
			async (_where, revision, next) => {
				const { f, git, source, start, log } = await leftRun("codex");
				const checkoutOf = (version: number) =>
					join(f.dir, "runs", `${item().id}-${version}`, "repo");
				for (const version of [1, 3, 4, 5]) {
					const checkout = checkoutOf(version);
					git(["worktree", "add", "--detach", checkout, "origin/main"]);
					writeFileSync(
						join(checkout, "unfinished.txt"),
						`revision ${version}\n`,
					);
				}
				const last = checkoutOf(revision);
				writeFileSync(join(last, "unfinished.txt"), "the last run\n");
				const lastReceipt = { ...readReceipt(f.dir), version: 5, repo: last };
				rmSync(receiptFile(f.dir, item()));
				saveReceipt(
					f.dir,
					{ ...lastReceipt, phase: "deferred", outcome: "failed" },
					{ ...item(), version: 5 },
				);
				Object.assign(f.control.history.data[0]!, {
					outcome: "failed",
					metadata: { dispatchVersion: 5 },
				});
				expect(
					await cleanupLaneWorktree(source, last, () => false, "completed"),
				).toBe(true);
				f.items[0]!.version = next;
				f.control.releaseTurnsImmediately = true;
				const runner = start();
				await runner.tick();
				await runner.drain();

				const savedRefs = git([
					"for-each-ref",
					"--format=%(refname)",
					`refs/lane-evicted/${item().id}-*/*`,
				]).split("\n");
				expect(savedRefs).toHaveLength(5);
				const ref = `refs/lane-evicted/${item().id}-${revision}/repo`;
				expect(git(["show", `${ref}:unfinished.txt`])).toBe("the last run");
				expect(f.briefs[0]).toContain(
					`newest first: ${ref} (commit ${git(["rev-parse", ref])})`,
				);
				expect(log()).toContain(`the brief names saved work ${ref}`);
				// A checkout on the same path would later be saved over that ref.
				expect(readReceipt(f.dir, { ...item(), version: next }).repo).not.toBe(
					last,
				);
			},
		);

		it("names the unfinished files a run left in another runner's folder", async () => {
			const { f, git, source, repo, start, lose, log } = await leftRun("codex");
			lose();
			const other = mkdtempSync(join(tmpdir(), "lane-other-runner-"));
			dirs.push(other);
			const last = join(other, "runs", `${item().id}-2`, "repo");
			await provisionLaneWorktree(source, last);
			writeFileSync(join(last, "unfinished.txt"), "the other runner\n");
			saveReceipt(other, { ...readReceipt(f.dir), repo: last });
			// This runner's own folder holds nothing of the Work.
			git(["worktree", "remove", "--force", "--force", repo]);
			rmSync(receiptFile(f.dir, item()));
			f.control.releaseTurnsImmediately = true;
			const runner = start();
			await runner.tick();
			await runner.drain();

			const ref = `refs/lane-evicted/${item().id}-2/repo`;
			expect(git(["show", `${ref}:unfinished.txt`])).toBe("the other runner");
			expect(f.briefs[0]).toContain(
				`${ref} (commit ${git(["rev-parse", ref])})`,
			);
			expect(git(["status", "--porcelain"], last)).toBe("?? unfinished.txt");
			expect(log()).toContain(`the brief names saved work ${ref}`);
			// Both checkouts would be saved under the same ref otherwise.
			expect(readReceipt(f.dir).repo).not.toEndWith("/repo");
		});
	});

	it.each(["approval wait", "missing capability"] as const)(
		"rarely reads a retained run whose session is gone, then re-admits it with its commits (%s)",
		async (cause) => {
			const f = fixture();
			const { repo: source, git } = gitFixture();
			const work = f.items[0]!;
			const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
			await provisionLaneWorktree(source, repo);
			git(
				["-c", "commit.gpgsign=false", "commit", "--allow-empty", "-m", "Kept"],
				repo,
			);
			const commit = git(["rev-parse", "HEAD"], repo);
			const session = "codex:lost-session";
			const attemptId = "fictional-earlier-attempt";
			const approvalWait = {
				id: "55555555-5555-4555-8555-555555555555",
				expiresAt: new Date(Date.now() + 60_000).toISOString(),
			};
			const blocked = [
				{
					code: "capability_blocked",
					detail: "Executor lacks capability example",
				},
			];
			const waits = cause === "approval wait";
			const { outcome: _, ...fence } = completedResult(work);
			const laneResult = {
				...fence,
				outcome: "deferred",
				reason: `Waiting for exact-call approval ${approvalWait.id}`,
			};
			saveReceipt(f.dir, {
				phase: "deferred",
				session,
				executorKey: "local-acme",
				routing: { executor: "codex" },
				repo,
				unpushedCommits: [commit],
				...(waits
					? {
							admissionState: "admitted",
							attemptId,
							outcome: "cancelled",
							approvalWait,
							laneResult,
						}
					: {
							admissionState: "not_sent",
							retainedAttemptId: attemptId,
							outcome: "failed",
							note: `Error: Admission not ready: ${JSON.stringify(blocked)}`,
							admissionRefusals: 9,
						}),
			});
			f.control.history.data = [
				{
					id: attemptId,
					externalSessionKey: session,
					outcome: waits ? "cancelled" : "failed",
					metadata: {
						dispatchVersion: work.version,
						...(waits ? { approvalWait, laneResult } : {}),
					},
				},
			];
			const cli = f.deps.cli!;
			let ready = false;
			let lostReads = 0;
			f.deps.cli = (async (args, env, ...rest) => {
				if (args[4] === "work" && args[5] === "readiness") {
					if (env.TEDIX_AGENT_SESSION === session) {
						lostReads++;
						// The CLI child's failure quotes its JSON error.
						throw new CliReadError(
							`Tedix CLI read failed (exit 1): ${JSON.stringify({ message: `Agent-Session "${session}" has not been started.` })}`,
						);
					}
					if (!ready) return { ready, reasons: blocked };
				}
				return cli(args, env, ...rest);
			}) as typeof cli;
			// Only the executor's own read knows about a missing capability.
			if (waits)
				f.control.projectionReadiness.set(work.id, {
					ready: false,
					reasons: blocked,
				});
			f.control.releaseTurnsImmediately = true;
			const dispatcher = f.restart();
			const start = Date.now();
			const clock = spyOn(Date, "now");
			try {
				for (let minute = 0; minute < 60; minute += 2) {
					clock.mockReturnValue(start + minute * 60_000);
					await dispatcher.tick();
					await dispatcher.drain();
				}
				expect(lostReads).toBeGreaterThan(0);
				expect(lostReads).toBeLessThanOrEqual(2);
				expect(workStarts(f.events)).toHaveLength(0);

				ready = true;
				f.control.projectionReadiness.delete(work.id);
				clock.mockReturnValue(start + 125 * 60_000);
				await dispatcher.tick();
				await dispatcher.drain();
			} finally {
				clock.mockRestore();
			}
			const starts = workStarts(f.events);
			expect(starts).toHaveLength(1);
			expect(starts[0]!.env.TEDIX_AGENT_SESSION).not.toBe(session);
			expect(f.briefs[0]).toContain(
				`Your exclusive source worktree is ${repo}.`,
			);
			expect(git(["rev-parse", "HEAD"], repo)).toBe(commit);
		},
		20_000,
	);

	it("leaves Work for a clean retry when a renewed Attempt lease is already expired", async () => {
		const f = fixture();
		f.control.cleanupRemoves = true;
		f.deps.provision = (_source, destination) => {
			mkdirSync(destination, { recursive: true });
			return destination;
		};
		await stopBeforeFirstTurn(f);
		f.deps.createHeartbeat = () => async () => ({
			expiresAt: new Date(Date.now() - 1_000).toISOString(),
		});
		const replacement = f.restart();
		await replacement.tick();
		await replacement.drain();
		expect(f.briefs).toHaveLength(0);
		const settle = f.events.find((e) => e.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--note") + 1]).toContain(
			"clean retry",
		);
		expect(f.events.some(requestsCompletion)).toBe(false);
	});
});

describe("Work with a task contract", () => {
	const taskContract: TaskContractTerms = {
		version: 2,
		goal: "Report pending runs",
		successCriterion: [{ path: ["outcome"], equals: "done" }],
		// The fixture's turn uses 100 input tokens, 40 of them cached, and 30 output.
		budget: { maxTokens: 100, maxCostUsd: 1 },
		remainingDepth: 0,
		errorAllowance: 1,
		returnFormat: {
			type: "object",
			properties: { outcome: { type: "string" } },
			required: ["outcome"],
			additionalProperties: false,
		},
		deadline: "2099-01-01T00:00:00.000Z",
	};

	/** Settles through the same contract check Tedix runs, not a scripted reply. */
	function contractedFixture(executor: "codex" | "claude-code") {
		const f = fixture({ executor });
		const work = f.items[0]!;
		work.acceptanceContract = { ...work.acceptanceContract!, taskContract };
		f.deps.observe = async () => ({
			session: { telemetry: { estimatedCostUsd: 0.25 } },
		});
		const launch = f.deps.launch!;
		f.deps.launch = async (args, deps) => {
			const exit = await launch(args, deps);
			await deps!.report!({ state: "working" }, []);
			return exit;
		};
		const cli = f.deps.cli!;
		f.deps.cli = async <T>(args: string[], env: NodeJS.ProcessEnv) => {
			const response = await cli<T>(args, env);
			if (
				args[5] === "settle" &&
				args[args.indexOf("--outcome") + 1] === "succeeded"
			) {
				const { metadata } = JSON.parse(args[args.indexOf("--input") + 1]!);
				try {
					validateTaskReturnedValue(taskContract, metadata.taskResult);
				} catch (error) {
					throw new CliReadError(`NOT_READY: ${String(error)}`, "CONFLICT");
				}
			}
			return response;
		};
		return f;
	}
	const reply = (taskOutput?: unknown) =>
		`TEDIX_LANE_RESULT ${JSON.stringify({ ...completedResult(), taskOutput })}`;

	it.each([
		{
			case: "a missing output is corrected",
			executor: "claude-code",
			first: undefined,
			second: { outcome: "done" },
			settled: "succeeded",
		},
		{
			case: "a wrong output is corrected through the Codex result file",
			executor: "codex",
			first: JSON.stringify({ outcome: "pending" }),
			second: JSON.stringify({ outcome: "done" }),
			settled: "succeeded",
		},
		{
			case: "an output that stays wrong is refused",
			executor: "claude-code",
			first: { outcome: "pending" },
			second: { outcome: "pending" },
			settled: "failed",
		},
	] as const)(
		"$case and settles $settled",
		async ({ executor, first, second, settled }) => {
			const f = contractedFixture(executor);
			f.control.finalMessage = reply(first);
			await f.dispatcher.tick();
			await until(() => f.releases.length === 1);
			// Only the agent's own failure on this Work version is an error.
			const { version } = f.items[0]!;
			exposeLiveAttempt(f);
			f.control.history.data.push(
				...[
					["agent", version],
					["agent", version - 1],
					["runner", version],
				].map(([failureSource, dispatchVersion], index) => ({
					id: `earlier-${index}`,
					outcome: "failed",
					metadata: { failureSource, dispatchVersion },
				})),
			);
			f.releases[0]!();
			await until(() => f.releases.length === 2);
			f.control.finalMessage = reply(second);
			f.releases[1]!();
			await f.dispatcher.drain();

			expect(f.briefs).toHaveLength(2);
			expect(f.briefs[0]).toContain('"outcome" equals "done"');
			expect(f.briefs[1]).toContain("return outcome=incomplete");
			const settles = f.events.filter((event) => event.verb === "settle");
			const last = settles.at(-1)!;
			expect(last.args[last.args.indexOf("--outcome") + 1]).toBe(settled);
			if (settled === "succeeded")
				expect(last.input!.metadata).toMatchObject({
					taskResult: {
						output: { outcome: "done" },
						usage: { tokens: 90, costUsd: 0.25 },
						errors: 1,
					},
				});
			else
				expect(last.args[last.args.indexOf("--note") + 1]).toContain(
					"Task success criterion failed",
				);
		},
	);
});

describe("structured dispatcher outcomes", () => {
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
		await runTurn(f, () => exposeLiveAttempt(f));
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
		await runTurn(f, () => exposeLiveAttempt(f));
		const settle = f.events.find((e) => e.verb === "settle")!;
		expect(settle.args[settle.args.indexOf("--outcome") + 1]).toBe("rejected");
		const note = settle.args[settle.args.indexOf("--note") + 1]!;
		expect(note).toContain("outcome=landed_unverified with existingCommits");
		expect(note).toContain("Already fixed on main");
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

	const reason = blockers.get(work.id)!;
	expect(reason).toStartWith("Error: x");
	expect(reason.length).toBeLessThanOrEqual(300);
	expect(log).toHaveBeenCalledWith("orphan-recovery-deferred", work.id, reason);
});

it("keeps the lease between a timed out Git proof read and the next settlement", async () => {
	const f = fixture();
	const attemptId = "99999999-9999-4999-8999-999999999999";
	saveReceipt(f.dir, {
		phase: "settling",
		admissionState: "admitted",
		attemptId,
		session: "codex:proof",
		executorKey: "key",
		outcome: "failed",
		baseCommit: "a".repeat(40),
		repo: f.dir,
	});
	let timeout = true;
	f.deps.workCommits = async () => {
		if (timeout) throw new Error("git fetch timed out");
		return [];
	};
	const runner = f.restart();
	try {
		await runner.settlement.settle(readReceipt(f.dir));
		expect(runner.leases.hasBridges).toBe(true);
		expect(f.events.some((event) => event.verb === "settle")).toBe(false);
		timeout = false;
		await runner.settlement.settle(readReceipt(f.dir));
		expect(runner.leases.hasBridges).toBe(false);
		expect(f.events.filter((event) => event.verb === "settle")).toHaveLength(1);
	} finally {
		runner.leases.stopBridges();
	}
});

it("leaves Work open when a run waiting for an approval has commits on main", async () => {
	const f = fixture();
	const commit = "b".repeat(40);
	const approvalWait = {
		id: "55555555-5555-4555-8555-555555555555",
		expiresAt: new Date(Date.now() + 60_000).toISOString(),
	};
	const { outcome: _, ...fence } = completedResult(f.items[0]!);
	saveReceipt(f.dir, {
		phase: "settling",
		admissionState: "admitted",
		attemptId: "99999999-9999-4999-8999-999999999999",
		session: "codex:waiting",
		executorKey: "key",
		outcome: "cancelled",
		approvalWait,
		laneResult: {
			...fence,
			outcome: "deferred",
			reason: `Waiting for exact-call approval ${approvalWait.id}`,
		},
		baseCommit: "a".repeat(40),
		repo: f.dir,
	});
	f.deps.workCommits = async () => [commit];
	const runner = f.restart();
	await runner.settlement.settle(readReceipt(f.dir));
	const { args } = f.events.find((event) => event.verb === "settle")!;
	expect(args[args.indexOf("--outcome") + 1]).toBe("cancelled");
	expect(JSON.parse(args[args.indexOf("--input") + 1]!).settlement).toEqual({
		mode: "commit",
		commitShas: [commit],
	});
});

it.each(["succeeded", "expired"])(
	"recovers a stopped run as %s without inventing a process exit",
	async (outcome) => {
		const f = fixture();
		const attemptId = "99999999-9999-4999-8999-999999999999";
		const session = "codex:ended";
		saveReceipt(f.dir, {
			phase: "admitted",
			admissionState: "admitted",
			attemptId,
			session,
			executorKey: "key",
		});
		f.control.history.data = [
			{
				id: attemptId,
				externalSessionKey: session,
				outcome,
				runtimeState: outcome === "expired" ? "expired" : "finished",
				expiresAt: new Date(Date.now() - 60_000).toISOString(),
				metadata: { dispatchVersion: 2 },
			},
		];
		await takeOverRetainedRuns(tickTakeoverHost(f.dispatcher));
		const receipt = readReceipt(f.dir);
		expect(receipt.outcome).toBe(outcome);
		expect(receipt.note).toContain(outcome);
		expect(receipt.note).not.toContain("SIGTERM");
		expect(workStarts(f.events)).toHaveLength(0);
	},
);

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
		routing: { executor: "t3" },
		// Its first try at reading the usage failed.
		usageRecovery: { tries: 1, retryAt: Date.now() + 3_600_000 },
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
	expect(workStarts(f.events)).toHaveLength(0);

	// Restart between observations: the receipt, not a process-local timer,
	// proves the old interrupt was sent.
	const retry = f.restart();
	retry.options.repo = source;
	f.control.releaseTurnsImmediately = true;
	await retry.tick();
	await retry.drain();
	expect(workStarts(f.events)).toHaveLength(1);
	// The new Attempt must not lose the token count the old one still owes.
	expect(readReceipt(f.dir).earlierUsage).toMatchObject([
		{ attemptId, session, t3Turn: { runId: "run-1" } },
	]);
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

it.each(["stopped", "pending"] as const)(
	"hands back a commit made after an expired run was last read (T3 turn %s)",
	async (turn) => {
		const f = fixture();
		const work = f.items[0]!;
		const repo = join(f.dir, "runs", `${work.id}-${work.version}`, "repo");
		mkdirSync(join(repo, ".git"), { recursive: true });
		const attemptId = "99999999-9999-4999-8999-999999999999";
		const session = "t3:thread-1";
		saveReceipt(f.dir, {
			phase: "running",
			admissionState: "admitted",
			attemptId,
			session,
			executorKey: "key",
			repo,
			unpushedCommits: [],
			t3Turn: { marker: "turn", runId: "run-1" },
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
		f.items.splice(0);
		f.deps.t3StopRetainedTurn = async () =>
			turn === "stopped"
				? { status: "stopped" as const }
				: {
						status: "pending" as const,
						check: {
							runId: "run-1",
							activity: "busy",
							unchangedSince: Date.now(),
						},
					};
		const commit = "a".repeat(40);
		f.control.unpushedCommits = [commit];
		const runner = f.restart();
		await runner.tick();
		await runner.drain();
		expect(readReceipt(f.dir).unpushedCommits).toEqual([commit]);
		expect(
			f.events.filter(
				(event) =>
					event.verb === "comment" &&
					event.args.some((arg) => arg.includes(commit)),
			),
		).toHaveLength(1);
	},
);

describe("an expired run whose T3 session started a later turn", () => {
	async function laterTurn(executor: "codex" | "t3" = "codex") {
		const f = fixture({ executor });
		f.control.uniqueAttempts = executor === "t3";
		const { repo: source } = gitFixture();
		const work = f.items[0]!;
		const parent = "44444444-4444-4444-8444-444444444444";
		work.metadata = { ...work.metadata, reviewStep: "check" };
		work.reviewOfWorkItemId = parent;
		const run = join(f.dir, "runs", `${work.id}-${work.version}`);
		const repo = join(run, "repo");
		await provisionLaneWorktree(source, repo);
		const attemptId = "99999999-9999-4999-8999-999999999999";
		const session = "t3:thread-1";
		saveReceipt(f.dir, {
			phase: "deferred",
			outcome: "expired",
			leaseRejected: true,
			admissionState: "admitted",
			attemptId,
			session,
			executorKey: "key",
			repo,
			sourceRepo: source,
			t3Turn: { marker: "prior turn", runId: "run-1", stopRequested: true },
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
		const thread = { live: true };
		f.deps.t3StopRetainedTurn = async (id) =>
			id === "thread-1" && thread.live
				? { status: "superseded" as const, runId: "run-1", laterRunId: "run-2" }
				: { status: "stopped" };
		f.deps.provision = (from, to) => provisionLaneWorktree(from, to);
		f.control.releaseTurnsImmediately = true;
		const pass = async () => {
			const runner = f.restart();
			runner.options.repo = source;
			await runner.tick();
			await runner.drain();
			return runner;
		};
		const comments = () =>
			f.events.filter(
				(event) => event.verb === "comment" && event.args[6] === parent,
			);
		return { ...f, repo, run, thread, pass, comments };
	}

	it("retries a Check in its own checkout and protects the live one", async () => {
		const f = await laterTurn();
		const install = f.deps.installDependencies;
		// The first try stops after its checkout exists but before admission.
		f.deps.installDependencies = async () => {
			throw new Error("Install failed");
		};
		await f.pass();
		expect(workStarts(f.events)).toHaveLength(0);
		const failed = readReceipt(f.dir);
		expect(failed.repo).toBe(f.repo);
		expect(failed.t3Turn).toMatchObject({ runId: "run-1" });
		const retryRepo = failed.liveCheckouts![0]!.retryRepo!;
		delete failed.preparationFailure;
		writeFileSync(
			join(f.dir, `${failed.itemId}-${failed.version}.json`),
			JSON.stringify(failed),
		);

		f.deps.installDependencies = install;
		await f.pass();
		expect(workStarts(f.events)).toHaveLength(1);
		expect(f.control.installed).toEqual([retryRepo]);
		expect(retryRepo).not.toBe(f.repo);
		expect(f.briefs[0]).toContain("still uses the earlier checkout");
		expect(f.comments()).toHaveLength(0);

		// The retry ended, but cleanup would stop every process in the folder.
		const settled = readReceipt(f.dir);
		expect(settled).toMatchObject({
			repo: retryRepo,
			attemptId: "fictional-attempt",
		});
		expect(settled.liveCheckouts).toMatchObject([{ repo: f.repo }]);
		expect(runFolderSettled(f.run, true)).toBe(false);
		expect(existsSync(f.repo)).toBe(true);

		f.items.splice(0);
		f.thread.live = false;
		await f.pass();
		expect(readReceipt(f.dir).liveCheckouts).toBeUndefined();
		expect(runFolderSettled(f.run, true)).toBe(true);
	});

	it("gives the turn T3 resumed a new Attempt in its own checkout", async () => {
		const f = await laterTurn("t3");
		f.items[0]!.metadata = {
			executor: "t3",
			laneDispatch: { executor: "t3", model: "claudeAgent/test" },
		};
		f.deps.t3Probe = async () => ({
			environmentId: "test",
			capabilities: [],
			providers: [
				{
					id: "claudeAgent",
					available: true,
					models: [{ id: "test" }],
					headroom: () => 90,
				},
			],
		});
		delete f.items[0]!.reviewOfWorkItemId;
		f.deps.prepareHostedSession = async (_executor, request) => {
			f.control.threadSessions.push(request.resume?.sessionId);
			return {
				thread: { id: "thread-1", cliVersion: "0.1.17" },
				model: "test",
				modelProvider: "claudeAgent",
				openSession: async () => {
					throw new Error("Use the simulated launcher");
				},
			};
		};
		writeFileSync(join(f.repo, "unsaved.txt"), "only copy");
		await f.pass();
		expect(workStarts(f.events)).toHaveLength(1);
		expect(f.comments()).toHaveLength(0);
		// Nothing is installed or moved under the turn that still works there.
		expect(f.control.installed).toEqual([]);
		expect(f.control.threadSessions).toEqual(["thread-1"]);
		expect(f.briefs[0]).toContain("You now hold a new Attempt");
		expect(readReceipt(f.dir)).toMatchObject({
			repo: f.repo,
			attemptId: "fictional-attempt-1",
			outcome: "succeeded",
			agentStoreAttemptId: "99999999-9999-4999-8999-999999999999",
		});
		expect(readReceipt(f.dir).liveCheckouts).toBeUndefined();
		expect(readFileSync(join(f.repo, "unsaved.txt"), "utf8")).toBe("only copy");
	});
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
		return { ...f, dispatcher, attempt: exposeLiveAttempt(f) };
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
		expect(workStarts(events)).toHaveLength(1);
	});

	it("does not declare success if the original Attempt expired before turn-end recovery", async () => {
		const f = await deferTurnEnd(3);
		const { dispatcher, attempt } = f;
		attempt.outcome = "expired";
		attempt.expiresAt = new Date(Date.now() - 60_000).toISOString();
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
