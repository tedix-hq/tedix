import {
	afterEach,
	beforeEach,
	describe,
	expect,
	spyOn,
	test,
	vi,
} from "bun:test";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeDispatcherHealthSource } from "./dispatcher-health-source";
import { machineRunningCallPath } from "./machine-tools-identity";
import { beginFileLock } from "./local-file-lock";
import { parseServeOptions } from "./lane-serve-options";
import { installLaneService } from "./lane-service";
import { laneChildEnv } from "./lane-child-env";
import { laneTestSignInEnv } from "./lane-test-signin";
import { buildStatusReport, renderStatusReport } from "./status";
import {
	laneProcessIdentity,
	setLaneProcessReaders,
} from "./lane-process-recovery";
import { changeRunner, listRunners } from "./supervise-runners-command";
import { readDutyStatuses } from "./supervise-duty-status";
import { SuperviseDuties } from "./supervise-duties";
import { MachineToolsDuty } from "./supervise-machine-tools";
import { readRunnersPause, runnersPausePath } from "./runners-pause";
import {
	readRunnerChildRecord,
	readRunnerDuties,
	RUNNERS_FILE,
	runnerChildRecordPath,
	writeRunnerChildRecord,
	writeRunnerDuty,
} from "./supervise-runner-records";
import { hasRetainedRunners } from "./supervise-runner-retention";
import { runnerKey, type RunnerDuty } from "./supervise-runner-schema";
import {
	type RunnerChild,
	runnerDutyFromServeOptions,
	runnerLogPath,
	runnerServeArgs,
} from "./supervise-runner-process";
import { spawnAtOwnPriority } from "./supervise-runner-lifecycle";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runner-restart";
import { RunnerDuties, type RunnerDutiesDeps } from "./supervise-runners";
const runner = (extra: Partial<RunnerDuty> = {}): RunnerDuty => ({
	workspace: "fixture",
	organization: "org_fixture",
	executor: "codex",
	rules: "runner-rules",
	repo: "/repo/fixture",
	coordinated: false,
	acceptProposed: false,
	enabled: true,
	...extra,
});

let config: string;
let env: NodeJS.ProcessEnv;
beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-runners-"));
	env = { TEDIX_CONFIG_DIR: config };
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

function writeDuties(...runners: RunnerDuty[]) {
	writeFileSync(
		join(config, RUNNERS_FILE),
		JSON.stringify({ version: 1, runners }),
	);
}

test("reads the menu once when a scope gains an enabled policy-controlled runner", async () => {
	const duties = new RunnerDuties({ env });
	const read = vi.fn(async () => null);
	const override = runner({ runnerMenuOverride: true });
	writeDuties(override, runner({ executor: "claude-code", enabled: false }));
	await duties.refreshPolicies(read);
	expect(read).not.toHaveBeenCalled();
	writeDuties(
		override,
		runner({ executor: "claude-code" }),
		runner({ executor: "opencode" }),
	);
	await duties.refreshPolicies(read);
	expect(read).toHaveBeenCalledTimes(1);
});

describe("supervising machine tools", () => {
	test.each([true, false])(
		"waits for the exit callback before replacing the child (exits on SIGTERM: %s)",
		(exitsOnTerm) => {
			const signals: NodeJS.Signals[] = [];
			const exits: Parameters<RunnerChild["onExit"]>[0][] = [];
			const duty = new MachineToolsDuty({
				env,
				log: () => {},
				identity: () => "fixture-process-identity",
				program: () => ["/bin/tedix", []],
				spawn: (_command, args) => {
					expect(args).toContain("--machine-tools-only");
					return {
						pid: 100 + exits.length,
						onExit: (listener) => exits.push(listener),
						stop: (signal) => signals.push(signal),
					};
				},
			});
			vi.useFakeTimers();
			try {
				writeDuties(runner());
				duty.tick();
				writeDuties(runner({ enabled: false }));
				duty.tick();
				duty.stop();
				writeDuties(runner());
				duty.tick();
				expect(exits).toHaveLength(1);
				expect(duty.isRunning()).toBe(true);
				expect(signals).toEqual(["SIGTERM"]);
				vi.advanceTimersByTime(9_999);
				expect(signals).toEqual(["SIGTERM"]);

				if (!exitsOnTerm) {
					vi.advanceTimersByTime(1);
					expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
					duty.tick();
					expect(exits).toHaveLength(1);
				}

				exits[0]!(null, exitsOnTerm ? "SIGTERM" : "SIGKILL");
				expect(duty.isRunning()).toBe(false);
				duty.tick();
				expect(exits).toHaveLength(2);
				vi.advanceTimersByTime(10_000);
				expect(signals).toEqual(
					exitsOnTerm ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"],
				);
			} finally {
				vi.useRealTimers();
			}
		},
	);
});

describe("restarting the supervisor for a CLI update", () => {
	type Exit = Parameters<RunnerChild["onExit"]>[0];

	test("an update with an active run keeps one machine-tools process serving, across the restart too", async () => {
		let now = 1_000_000;
		let installed: string | undefined;
		const exits: Exit[] = [];
		const signals: [number, NodeJS.Signals][] = [];
		const deps = {
			env,
			now: () => now,
			log: () => {},
			identity: () => "fixture-process-identity",
			program: (): [string, string[]] => ["/bin/tedix", []],
			signalRunner: (pid: number, signal: NodeJS.Signals) =>
				signals.push([pid, signal]),
		};
		const child = (onExit: (exit: Exit) => void): RunnerChild => ({
			pid: process.pid,
			onExit,
			stop: (signal) => signals.push([process.pid, signal]),
		});
		// The runner stays busy: it never leaves for the update.
		const runners = new RunnerDuties({
			...deps,
			runnerLogOwners: () => new Map(),
			spawn: () => child(() => {}),
		});
		spyOn(runners, "refreshPolicies").mockResolvedValue();
		const machineTools = new MachineToolsDuty({
			...deps,
			spawn: () => child((exit) => exits.push(exit)),
		});
		const restart = vi.fn(() => true);
		const supervisor = new SuperviseDuties({
			runners,
			machineTools,
			readInstalled: async () => installed,
			canRestart: () => true,
			restart,
			appGone: () => false,
			paused: () => false,
			log: () => {},
			now: () => now,
		});
		writeDuties(runner());
		await supervisor.check();
		await sleep(0);
		expect(exits).toHaveLength(1);

		now += 60_000;
		installed = "99.0.0";
		await supervisor.check();
		exits[0]!(RUNNER_UPDATE_EXIT_CODE, null);
		await supervisor.replace();
		expect(exits).toHaveLength(2);
		expect(machineTools.isRunning()).toBe(true);
		expect(restart).not.toHaveBeenCalled();

		// The run hangs: the update goes on without it and stops nothing.
		now += 5 * 60_000;
		await supervisor.check();
		expect(restart).toHaveBeenCalledTimes(1);
		supervisor.stop();
		expect(signals).toEqual([]);

		const next = new MachineToolsDuty({
			...deps,
			spawn: () => {
				throw new Error("started a second process");
			},
		});
		next.tick();
		expect(next.isRunning()).toBe(true);

		// It is on another CLI than this supervisor. Past the longest call it is hung.
		const clock = spyOn(performance, "now");
		try {
			clock.mockReturnValue(performance.now() + 60 * 60_000);
			// A call it is running is not stopped, until that call is past its time.
			mkdirSync(join(config, "machine-tools"), { recursive: true });
			writeFileSync(
				machineRunningCallPath(env),
				JSON.stringify({ pid: process.pid, startedAt: now }),
			);
			next.tick();
			expect(signals).toEqual([]);
			now += 60 * 60_000;
			next.tick();
			expect(signals).toEqual([[-process.pid, "SIGTERM"]]);
		} finally {
			clock.mockRestore();
		}
	});
});

describe("running the dispatchers", () => {
	type Exit = Parameters<RunnerChild["onExit"]>[0];
	function setup(overrides: Partial<RunnerDutiesDeps> = {}) {
		let now = 1_000_000;
		const spawned: { pid: number; exit: Exit }[] = [];
		const stops: NodeJS.Signals[] = [];
		const signals: [number, NodeJS.Signals][] = [];
		const duties = new RunnerDuties({
			env,
			identity: () => "fixture-process-identity",
			runnerProcess: () => true,
			runnerLogOwners: () => new Map(),
			signalRunner: (pid, signal) => signals.push([pid, signal]),
			now: () => now,
			log: () => {},
			program: () => ["/bin/tedix", []],
			spawn: () => {
				const pid = 100 + spawned.length;
				return {
					pid,
					onExit: (exit) => spawned.push({ pid, exit }),
					stop: (signal) => stops.push(signal),
				};
			},
			...overrides,
		});
		return {
			duties,
			spawned,
			stops,
			signals,
			advance: (ms: number) => {
				now += ms;
			},
			now: () => now,
		};
	}

	test("stops a runner that stands still, but not a busy or a sleeping one", () => {
		writeRunnerDuty(env, runner());
		// A live run keeps its heartbeat fresh while the runner stands still.
		const directory = join(config, "dispatchers", runnerKey(runner()));
		mkdirSync(directory, { recursive: true });
		writeFileSync(join(directory, "run-heartbeat.state"), "{}");
		let written = 0;
		let cpuMs = 0;
		const { duties, spawned, signals, advance, now } = setup({
			logWrittenAt: () => written,
			cpuMs: () => cpuMs,
		});
		// The supervisor looks every 15 seconds.
		const pass = (ms: number) => {
			for (let left = ms; left > 0; left -= 15_000) {
				advance(15_000);
				duties.tick();
			}
		};
		duties.tick();
		written = now();

		// Busy: the log stands still, the processor does not.
		pass(4 * 60_000);
		cpuMs += 30_000;
		pass(60_000);
		cpuMs += 30_000;
		pass(60_000);
		expect(signals).toEqual([]);

		// Asleep: one long gap between two looks, then the log is old.
		written = now();
		advance(10 * 60_000);
		duties.tick();
		pass(60_000);
		expect(signals).toEqual([]);

		// Still: nothing written and no processor time for five minutes.
		pass(5 * 60_000);
		expect(signals).toEqual([[100, "SIGKILL"]]);
		spawned[0]!.exit(null, "SIGKILL");
		const problem = readDutyStatuses(env)[0]?.lastProblem ?? "";
		expect(problem).toContain("stood still");
		expect(problem).toContain("runs were kept");

		// The next one starts after the usual wait and is watched afresh.
		pass(15_000);
		expect(spawned).toHaveLength(2);
		pass(60_000);
		expect(signals).toHaveLength(1);
	});

	test("reports SIGTERM and the last stderr line after a supervised runner drains", async () => {
		const duty = runner({ repo: config });
		const lock = beginFileLock(
			join(config, "dispatchers", runnerKey(duty), "lock"),
		);
		const cli = join(import.meta.dir, "index.ts");
		const supervisor = new RunnerDuties({
			env,
			program: () => [process.execPath, [cli]],
			// Under the utility clamp a busy Mac can take a minute to start it.
			spawn: spawnAtOwnPriority,
			log: () => {},
		});
		const errorLine = `Dispatcher waiting for ${process.pid} to finish draining`;
		const reason = `Runner stopped by SIGTERM — ${errorLine}`;
		const log = runnerLogPath(env, duty);
		writeDuties(duty);
		// A real process: starting and exiting can take seconds on a busy Mac.
		const deadline = Date.now() + 50_000;
		const until = async (done: () => boolean) => {
			while (!done() && Date.now() < deadline) await sleep(10);
		};
		try {
			supervisor.tick();
			const pid = supervisor.status()[0]?.pid;
			expect(pid).toBeGreaterThan(1);
			// A lock holder keeps the runner local and tells us its signal handler is installed.
			await until(() => readFileSync(log, "utf8").includes(errorLine));
			expect(readFileSync(log, "utf8")).toContain(errorLine);
			process.kill(pid!, "SIGTERM");
			await until(() => supervisor.status().length === 0);
			expect(supervisor.status()).toEqual([]);

			const duties = readDutyStatuses(env);
			const status = buildStatusReport({
				conversationId: "fixture",
				runSet: {},
				duties,
				workspace: duty.workspace,
				organization: duty.organization,
			});
			expect(renderStatusReport(status, { json: false })).toContain(reason);
			const output = spyOn(console, "log").mockImplementation(() => {});
			try {
				expect(listRunners(env, { tty: true })).toBe(0);
				expect(output.mock.calls[0]?.[0]).toContain(reason);
			} finally {
				output.mockRestore();
			}
		} finally {
			supervisor.stop();
			lock.release();
		}
	}, 60_000);

	test("a saved pause stops a live dispatcher left by the previous supervisor", async () => {
		const duty = runner({ repo: config });
		writeDuties(duty);
		// Keep the real dispatcher local while it waits for the executor lock.
		const lock = beginFileLock(
			join(config, "dispatchers", runnerKey(duty), "lock"),
		);
		const previous = new RunnerDuties({
			env,
			program: () => [process.execPath, [join(import.meta.dir, "index.ts")]],
			spawn: spawnAtOwnPriority,
			log: () => {},
		});
		const spawn = vi.fn(() => {
			throw new Error("a paused supervisor must not start a runner");
		});
		const signalRunner = vi.fn((pid: number, signal: NodeJS.Signals) => {
			process.kill(pid, signal);
		});
		const replacement = new SuperviseDuties({
			runners: new RunnerDuties({ env, spawn, signalRunner, log: () => {} }),
			readInstalled: async () => undefined,
			canRestart: () => false,
			restart: () => false,
			appGone: () => false,
			paused: () => Boolean(readRunnersPause(config)),
			log: () => {},
		});
		const deadline = Date.now() + 50_000;
		const until = async (done: () => boolean) => {
			while (!done() && Date.now() < deadline) await sleep(10);
		};
		try {
			previous.tick();
			const pid = previous.status()[0]?.pid;
			if (pid == null || pid <= 1) throw new Error("dispatcher did not start");
			const log = runnerLogPath(env, duty);
			const waiting = () =>
				readFileSync(log, "utf8").includes(
					`Dispatcher waiting for ${process.pid} to finish draining`,
				);
			await until(waiting);
			expect(waiting()).toBe(true);
			writeFileSync(runnersPausePath(config), new Date().toISOString());
			await replacement.check();
			expect(signalRunner.mock.calls).toEqual([[pid, "SIGTERM"]]);
			await until(() => previous.status().length === 0);
			expect(previous.status()).toEqual([]);
			await replacement.check();
			await sleep(0);
			expect(spawn).not.toHaveBeenCalled();
		} finally {
			previous.stop();
			lock.release();
		}
	}, 60_000);

	test("backs off repeated exits and reports the restart countdown alongside disabled runners", () => {
		const f = setup();
		const active = runner();
		writeDuties(
			active,
			runner({ executor: "devin", enabled: false }),
			runner({ executor: "claude-code", enabled: false }),
		);
		for (const [index, elapsed] of [0, 5_000, 10_000, 20_000].entries()) {
			f.advance(elapsed);
			f.duties.tick();
			expect(f.spawned).toHaveLength(index + 1);
			f.spawned[index]!.exit(1, null);
		}
		const status = buildStatusReport({
			conversationId: "fixture",
			runSet: {},
			duties: readDutyStatuses(env),
			workspace: active.workspace,
			organization: active.organization,
			now: f.now(),
		});
		const output = renderStatusReport(status, { json: false });
		expect(output).toContain("\nRunners off: devin, claude-code");
		expect(output).toContain("Runner exited with code 1 (restarts in 40 s)");
		f.advance(39_999);
		f.duties.tick();
		expect(f.spawned).toHaveLength(4);
		f.advance(1);
		f.duties.tick();
		expect(f.spawned).toHaveLength(5);
	});

	function reportVersion(duty: RunnerDuty, pid: number, version?: string) {
		const directory = join(config, "dispatchers", runnerKey(duty));
		mkdirSync(directory, { recursive: true });
		writeDispatcherHealthSource(
			directory,
			{ scope: runnerServeArgs(duty), executor: duty.executor },
			pid,
			undefined,
			version,
		);
	}

	test("an update starts an idle runner again at once and waits only for the busy one", () => {
		let identity: string | undefined;
		const f = setup({ identity: () => identity });
		const idle = runner();
		const busy = runner({ executor: "t3" });
		writeDuties(idle, busy);
		f.duties.tick();
		reportVersion(idle, f.spawned[0]!.pid);
		reportVersion(busy, f.spawned[1]!.pid);
		f.advance(60_000);
		f.spawned[0]!.exit(RUNNER_UPDATE_EXIT_CODE, null);
		expect(f.duties.replacementDue()).toBe(true);
		f.duties.tick("99.0.0");
		expect(f.spawned).toHaveLength(3);

		f.spawned[1]!.exit(RUNNER_UPDATE_EXIT_CODE, null);
		// Until it reports its version the next supervisor would stop it.
		expect(f.duties.waitingForUpdate("99.0.0")).toBe(true);
		reportVersion(idle, f.spawned[2]!.pid, "99.0.0");
		expect(f.duties.waitingForUpdate("99.0.0")).toBe(false);
		expect(f.duties.waitingForUpdate()).toBe(true);
		expect(f.stops).toEqual([]);

		// The read at the start failed; the next supervisor needs it to adopt.
		expect(readRunnerChildRecord(env, idle).identity).toBeUndefined();
		identity = "fixture-process-identity";
		f.duties.tick("99.0.0");
		expect(readRunnerChildRecord(env, idle)).toMatchObject({
			pid: f.spawned[2]!.pid,
			identity,
		});
	});

	test("an adopted runner that left for an update is replaced without a backoff", () => {
		const duty = runner();
		let identity: string | undefined = "fixture-process-identity";
		const f = setup({ identity: () => identity });
		writeDuties(duty);
		writeRunnerChildRecord(env, duty, {
			pid: process.pid,
			startedAt: 1,
			identity,
		});
		reportVersion(duty, process.pid);
		const lock = beginFileLock(
			join(config, "dispatchers", runnerKey(duty), "lock"),
		);
		try {
			const paused = setup();
			paused.duties.pause();
			expect(paused.signals).toEqual([[process.pid, "SIGTERM"]]);
			expect(paused.duties.status()).toEqual([]);

			f.duties.tick();
			expect(f.duties.status()).toHaveLength(1);
		} finally {
			lock.release();
		}
		identity = undefined;
		rmSync(runnerChildRecordPath(env, duty));
		f.duties.tick("99.0.0");
		expect(f.duties.replacementDue()).toBe(true);
		f.duties.tick("99.0.0");
		expect(f.spawned).toHaveLength(1);
	});

	test("ignores malformed and unfinished child records when checking for live runners", () => {
		const duty = runner();
		const path = runnerChildRecordPath(env, duty);
		writeRunnerChildRecord(env, duty, { pid: process.pid, startedAt: 1 });
		expect(hasRetainedRunners(env)).toBe(true);
		writeFileSync(`${path}.tmp`, readFileSync(path));
		writeFileSync(path, JSON.stringify({ pid: process.pid, startedAt: "1" }));
		expect(readRunnerChildRecord(env, duty)).toEqual({});
		expect(hasRetainedRunners(env)).toBe(false);
	});

	test("retires a stale recorded runner and an unrecorded log owner before starting the current CLI", () => {
		const duty = runner();
		const orphan = 100_000;
		const signals: [number, NodeJS.Signals][] = [];
		const live = new Set([process.pid, orphan]);
		const f = setup({
			identity: (pid) => (live.has(pid) ? `birth-${pid}` : undefined),
			runnerLogOwners: () =>
				new Map([[runnerLogPath(env, duty), live.has(orphan) ? [orphan] : []]]),
			signalRunner: (pid, signal) => {
				signals.push([pid, signal]);
				if (signal === "SIGKILL") live.delete(pid);
			},
		});
		writeDuties(duty);
		writeRunnerChildRecord(env, duty, {
			pid: process.pid,
			startedAt: 1,
			identity: `birth-${process.pid}`,
		});
		reportVersion(duty, process.pid, "0.1.0");
		f.duties.tick();
		expect(signals).toEqual([
			[orphan, "SIGTERM"],
			[process.pid, "SIGTERM"],
		]);
		expect(f.spawned).toHaveLength(0);

		// The recorded runner drains; the forgotten runner ignores SIGTERM.
		live.delete(process.pid);
		rmSync(runnerChildRecordPath(env, duty));
		f.advance(14_999);
		f.duties.tick();
		expect(signals).toHaveLength(2);
		expect(f.spawned).toHaveLength(0);

		f.advance(1);
		f.duties.tick();
		expect(signals.at(-1)).toEqual([orphan, "SIGKILL"]);
		expect(f.spawned).toHaveLength(0);

		for (let check = 0; check < 2; check++)
			if (f.duties.replacementDue()) f.duties.tick();
		expect(f.spawned).toHaveLength(1);
	});

	test("adopts a surviving runner once and preserves its stop request across supervisor restarts", () => {
		const duty = runner();
		const f = setup();
		writeDuties(duty);
		writeRunnerChildRecord(env, duty, {
			pid: process.pid,
			startedAt: 1,
			identity: "fixture-process-identity",
		});
		reportVersion(duty, process.pid);
		const lock = beginFileLock(
			join(config, "dispatchers", runnerKey(duty), "lock"),
		);
		try {
			f.duties.tick();
			expect(f.spawned).toHaveLength(0);
			expect(f.duties.status()[0]).toMatchObject({
				pid: process.pid,
				state: "running",
			});
			f.duties.stop();
		} finally {
			lock.release();
		}
		expect(f.signals).toEqual([[process.pid, "SIGTERM"]]);
		const replacement = setup();
		replacement.duties.tick();
		expect(replacement.duties.status()).toEqual([]);
		expect(replacement.spawned).toHaveLength(0);
		expect(replacement.signals).toEqual([]);
	});

	test.skipIf(process.platform === "win32")(
		"a retained child blocks replacement while live, then a real zombie releases the duty",
		async () => {
			const child = Bun.spawn(
				[
					"python3",
					"-c",
					`
import os,sys
r,w=os.pipe()
pid=os.fork()
if pid==0:
 os.close(w)
 os.read(r,1)
 os._exit(0)
os.close(r)
print(pid,flush=True)
sys.stdin.readline()
os.close(w)
sys.stdin.readline()
os.waitpid(pid,0)
`,
				],
				{ stdin: "pipe", stdout: "pipe" },
			);
			const reader = child.stdout.getReader();
			try {
				const pid = Number(
					new TextDecoder().decode((await reader.read()).value),
				);
				expect(pid).toBeGreaterThan(1);
				const log = vi.fn();
				const f = setup({ identity: () => undefined, log });
				const duty = runner();
				writeDuties(duty);
				writeRunnerChildRecord(env, duty, { pid, startedAt: 1 });
				f.duties.tick();
				f.advance(121000);
				f.duties.tick();
				expect(f.spawned).toHaveLength(0);
				child.stdin.write("exit\n");
				await child.stdin.flush();
				const deadline = Date.now() + 2000;
				while (Date.now() < deadline) {
					const state = Bun.spawnSync(["ps", "-p", String(pid), "-o", "state="])
						.stdout.toString()
						.trim();
					if (state.startsWith("Z")) break;
					await sleep(10);
				}
				process.kill(pid, 0);
				f.duties.tick();
				expect(f.spawned).toHaveLength(1);
				expect(f.signals).toEqual([]);
				expect(
					log.mock.calls.some(([line]) => String(line).includes("recovered")),
				).toBe(true);
			} finally {
				child.stdin.end();
				await child.exited;
			}
		},
	);

	test("a live legacy or reused PID is held as unknown, never adopted or stopped", () => {
		const duty = runner();
		writeDuties(duty);
		for (const identity of [undefined, "old-process-identity"]) {
			const f = setup();
			writeRunnerChildRecord(env, duty, {
				pid: process.pid,
				startedAt: 1,
				identity,
			});
			f.duties.tick();
			expect(f.spawned).toHaveLength(0);
			expect(f.duties.status()).toEqual([]);
			expect(readDutyStatuses(env)[0]?.state).toBe("unknown");
			f.advance(121000);
			f.duties.tick();
			expect(f.spawned).toHaveLength(0);
			f.duties.pause();
			expect(f.signals).toEqual([]);
		}
	});

	test("a stopped runner that is still alive stays listed as stopping with its pid until it exits", () => {
		const duty = runner();
		const f = setup();
		writeDuties(duty);
		f.duties.tick();
		f.duties.stop();

		const { pid, exit } = f.spawned[0]!;
		expect(f.stops).toEqual(["SIGTERM"]);
		expect(f.duties.status()[0]).toMatchObject({
			pid,
			state: "stopping",
		});

		exit(0, null);
		expect(f.duties.status()).toEqual([]);
		expect(existsSync(runnerChildRecordPath(env, duty))).toBe(false);
	});

	test("strict restart only signals a process whose identity matches the record", () => {
		const duty = runner();
		writeDuties(duty);
		setLaneProcessReaders(
			(pid) => ({ pgid: pid, start: ["current"], argv: [duty.organization] }),
			() => homedir(),
		);
		const kill = spyOn(process, "kill").mockReturnValue(true);
		const error = spyOn(console, "error").mockImplementation(() => {});
		const output = spyOn(console, "log").mockImplementation(() => {});
		try {
			const restart = () =>
				changeRunner(env, "restart", runnerKey(duty), { requireRunning: true });
			for (const identity of [undefined, "stale-process"]) {
				writeRunnerChildRecord(env, duty, { pid: process.pid, identity });
				kill.mockClear();
				expect(restart()).toBe(1);
				expect(kill.mock.calls.filter(([, signal]) => signal !== 0)).toEqual(
					[],
				);
			}
			writeRunnerChildRecord(env, duty, {
				pid: process.pid,
				identity: laneProcessIdentity(
					process.pid,
					duty.organization,
					homedir(),
				),
			});
			expect(restart()).toBe(0);
			expect(kill).toHaveBeenLastCalledWith(process.pid, "SIGTERM");
		} finally {
			kill.mockRestore();
			error.mockRestore();
			output.mockRestore();
			setLaneProcessReaders();
		}
	});

	test("`supervise runners` checks the process itself, so a stopping runner is not shown as stopped", () => {
		const duty = runner();
		writeDuties(duty);
		setLaneProcessReaders(
			(pid) => ({ pgid: pid, start: ["t"], argv: [duty.organization] }),
			() => homedir(),
		);
		const output = spyOn(console, "log").mockImplementation(() => {});
		const list = () => {
			listRunners(env, { json: true });
			return JSON.parse(output.mock.calls.at(-1)![0]).runners[0];
		};
		try {
			const identity = laneProcessIdentity(
				process.pid,
				duty.organization,
				homedir(),
			);
			writeRunnerChildRecord(env, duty, {
				pid: process.pid,
				identity,
				stopRequestedAt: 2,
			});
			expect(list()).toMatchObject({
				running: true,
				state: "stopping",
				pid: process.pid,
			});
			writeRunnerChildRecord(env, duty, {
				pid: process.pid,
				identity: "other",
			});
			expect(list()).toMatchObject({
				running: false,
				state: "unverified",
				pid: process.pid,
			});
			writeRunnerChildRecord(env, duty, { pid: 2 ** 22 + 1, identity });
			expect(list()).toMatchObject({
				running: false,
				state: "stopped",
				pid: null,
			});
		} finally {
			output.mockRestore();
			setLaneProcessReaders();
		}
	});
});

test("reinstall preserves and prints the saved custom lane key", () => {
	const key = "1234567890abcdef";
	writeRunnerDuty(env, runner({ key }));
	const options = parseServeOptions(
		[
			"--install",
			"--executor",
			"codex",
			"--workspace",
			"fixture",
			"--organization",
			"org_fixture",
			"--repo",
			"/repo/updated",
		],
		env,
	);
	const output = spyOn(console, "log").mockImplementation(() => {});
	try {
		expect(installLaneService(options, env, false)).toBe(0);
		expect(readRunnerDuties(env)).toMatchObject([
			{ key, repo: "/repo/updated" },
		]);
		expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({
			replaced: true,
			lane: key,
		});
	} finally {
		output.mockRestore();
	}
});

test("keeps existing dispatcher directory names for T3 lanes", () => {
	const lane = {
		organization: "org-a",
		workspace: "connect",
		executor: "t3",
	} as const;
	expect(runnerKey(lane)).toBe("6d4d6ebbedff4451");
	expect(runnerKey({ ...lane, project: "p1" })).toBe("37b90051217b33cd");
});

test("keeps the selected organization and workspace when dropping inherited identity", () => {
	const args = [
		"--executor",
		"codex",
		"--rules",
		"11111111-1111-4111-8111-111111111111",
	];
	const scope = { TEDIX_WORKSPACE: "acme", TEDIX_ORGANIZATION: "org_acme" };
	expect(() =>
		parseServeOptions(
			[...args, "--organization", "org_acme", "--organization", "org_other"],
			scope,
		),
	).toThrow("Conflicting");
	const duty = runnerDutyFromServeOptions(
		parseServeOptions(
			[
				...args,
				"--repo",
				"/repo/a&b",
				"--placement-config",
				"/repo/routes.json",
			],
			scope,
		),
	);
	const serveOptions = runnerServeArgs(duty).filter(
		(arg) => arg !== "lane" && arg !== "serve",
	);
	expect(
		runnerDutyFromServeOptions(parseServeOptions(serveOptions, {})),
	).toMatchObject({
		workspace: "acme",
		organization: "org_acme",
		repo: "/repo/a&b",
		routingConfig: "/repo/routes.json",
	});
	expect(
		laneChildEnv({
			...scope,
			CODEX_THREAD_ID: "parent",
			TEDIX_EXTERNAL_AGENT: "parent",
			TEDIX_TEST_SIGNIN_EMAIL: "check@example.test",
			TEDIX_TEST_MEMBER_SIGNIN_EMAIL: "member@example.test",
		}),
	).toEqual(scope);
});

test("a lane cannot replace a designated test address from the Keychain", () => {
	const env = {
		TEDIX_TEST_SIGNIN_EMAIL: "person@example.test",
		TEDIX_TEST_MEMBER_SIGNIN_EMAIL: " member@example.test ",
	};
	expect(
		laneTestSignInEnv(env, (name) =>
			name === "TEDIX_TEST_SIGNIN_EMAIL" ? "keychain@example.test" : undefined,
		),
	).toEqual({
		TEDIX_TEST_SIGNIN_EMAIL: "keychain@example.test",
		TEDIX_TEST_MEMBER_SIGNIN_EMAIL: "member@example.test",
	});
	expect(laneTestSignInEnv({}, () => "not an address")).toBeUndefined();
});
