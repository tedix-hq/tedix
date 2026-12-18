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
import { createHash } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { writeDispatcherHealthSource } from "./dispatcher-health-source";
import { beginFileLock } from "./local-file-lock";
import { parseServeOptions } from "./lane-serve-options";
import { installLaneService } from "./lane-service";
import { laneChildEnv } from "./lane-child-env";
import { checkLaneTestSignInEnv } from "./lane-test-signin";
import { buildStatusReport, renderStatusReport } from "./status";
import {
	laneProcessIdentity,
	setLaneProcessReaders,
} from "./lane-process-recovery";
import { changeRunner, listRunners } from "./supervise-runners-command";
import { readDutyStatuses } from "./supervise-duty-status";
import { MachineToolsDuty } from "./supervise-machine-tools";
import {
	hasRetainedRunners,
	readRunnerChildRecord,
	readRunnerDuties,
	RUNNERS_FILE,
	type RunnerDuty,
	runnerKey,
	writeRunnerChildRecord,
	writeRunnerDuty,
} from "./supervise-runner-records";
import {
	type RunnerChild,
	runnerDutyFromServeOptions,
	runnerLogPath,
	runnerServeArgs,
} from "./supervise-runner-process";
import { RUNNER_UPDATE_EXIT_CODE } from "./supervise-runner-restart";
import { RunnerDuties, type RunnerDutiesDeps } from "./supervise-runners";
const laneProcessIdentityFor = (pid: number, duty: RunnerDuty) =>
	laneProcessIdentity(pid, duty.organization, homedir());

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
beforeEach(() => {
	config = mkdtempSync(join(tmpdir(), "tedix-runners-"));
});
afterEach(() => rmSync(config, { recursive: true, force: true }));

describe("supervising machine tools", () => {
	test.each([true, false])(
		"waits for the exit callback before replacing the child (exits on SIGTERM: %s)",
		(exitsOnTerm) => {
			const signals: NodeJS.Signals[] = [];
			const exits: Parameters<RunnerChild["onExit"]>[0][] = [];
			const duty = new MachineToolsDuty({
				env: { TEDIX_CONFIG_DIR: config, PATH: "" },
				log: () => {},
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
			const write = (enabled: boolean) =>
				writeFileSync(
					join(config, RUNNERS_FILE),
					JSON.stringify({ version: 1, runners: [runner({ enabled })] }),
				);

			vi.useFakeTimers();
			try {
				write(true);
				duty.tick();
				expect(exits).toHaveLength(1);
				write(false);
				duty.tick();
				duty.stop();
				write(true);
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

describe("running the dispatchers", () => {
	type Fake = RunnerChild & {
		args: string[];
		exit: (code: number) => void;
		signal?: string;
	};
	function setup(overrides: Partial<RunnerDutiesDeps> = {}) {
		const env = { TEDIX_CONFIG_DIR: config };
		let now = 1_000_000;
		let nextPid = 100;
		const spawned: Fake[] = [];
		const lines: string[] = [];
		const killed: number[] = [];
		const duties = new RunnerDuties({
			env,
			identity: () => "fixture-process-identity",
			runnerProcess: () => true,
			kill: (pid) => killed.push(pid),
			now: () => now,
			log: (line) => lines.push(line),
			program: () => ["/bin/tedix", []],
			spawn: (_command, args) => {
				let listener: Parameters<RunnerChild["onExit"]>[0] | undefined;
				const child: Fake = {
					pid: nextPid++,
					args,
					onExit: (l) => {
						listener = l;
					},
					stop: (signal) => {
						child.signal = signal;
						child.exit(143);
					},
					exit: (code) => listener?.(code, null),
				};
				spawned.push(child);
				return child;
			},
			...overrides,
		});
		const write = (runners: RunnerDuty[]) =>
			writeFileSync(
				join(config, RUNNERS_FILE),
				JSON.stringify({ version: 1, runners }),
			);
		return {
			env,
			duties,
			spawned,
			lines,
			killed,
			write,
			advance: (ms: number) => {
				now += ms;
			},
			now: () => now,
			childFile: (l: RunnerDuty) =>
				join(config, "supervisor", "runners", `${runnerKey(l)}.json`),
		};
	}

	test("reports SIGTERM and the last stderr line after a supervised runner drains", async () => {
		const env = { TEDIX_CONFIG_DIR: config };
		const duty = runner({ repo: config });
		const lock = beginFileLock(
			join(config, "dispatchers", runnerKey(duty), "lock"),
		);
		const cli = join(import.meta.dir, "index.ts");
		const supervisor = new RunnerDuties({
			env,
			program: () => [process.execPath, [cli]],
			log: () => {},
		});
		const errorLine = `Dispatcher waiting for ${process.pid} to finish draining`;
		const reason = `Runner stopped by SIGTERM — ${errorLine}`;
		const log = runnerLogPath(env, duty);
		writeFileSync(
			join(config, RUNNERS_FILE),
			JSON.stringify({ version: 1, runners: [duty] }),
		);
		try {
			supervisor.tick();
			const pid = supervisor.status()[0]?.pid;
			expect(pid).toBeGreaterThan(1);
			// A lock holder keeps the runner local and tells us its signal handler is installed.
			for (
				let i = 0;
				i < 200 && !readFileSync(log, "utf8").includes(errorLine);
				i++
			)
				await sleep(10);
			expect(readFileSync(log, "utf8")).toContain(errorLine);
			process.kill(pid!, "SIGTERM");
			for (let i = 0; i < 200 && supervisor.status().length; i++)
				await sleep(10);

			const duties = readDutyStatuses(env);
			expect(duties[0]).toMatchObject({
				state: "waiting",
				lastExitCode: null,
				lastProblem: "Runner stopped by SIGTERM",
				lastExitStderr: errorLine,
			});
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
	});

	test("runner duties preserve an explicit dispatcher folder key", () => {
		const t3 = {
			organization: "org-a",
			workspace: "connect",
			executor: "t3",
		} as const;
		expect(runnerKey(t3)).toBe(
			createHash("sha256")
				.update("org-a:connect:t3")
				.digest("hex")
				.slice(0, 16),
		);
		expect(runnerKey({ ...t3, project: "p1" })).toBe(
			createHash("sha256")
				.update("org-a:connect:t3:p1")
				.digest("hex")
				.slice(0, 16),
		);
		expect(runnerKey({ ...t3, key: "b7fedc9baa3aaf33" })).toBe(
			"b7fedc9baa3aaf33",
		);
	});

	test("status lists disabled runners together and shows the restart countdown", () => {
		const f = setup();
		const active = runner();
		f.write([
			active,
			runner({ executor: "devin", enabled: false }),
			runner({ executor: "claude-code", enabled: false }),
		]);
		for (const elapsed of [0, 5_000, 10_000, 20_000]) {
			f.advance(elapsed);
			f.duties.tick();
			f.spawned.at(-1)!.exit(1);
		}
		const status = buildStatusReport({
			conversationId: "fixture",
			runSet: {},
			duties: readDutyStatuses(f.env),
			workspace: active.workspace,
			organization: active.organization,
			now: f.now(),
		});
		const output = renderStatusReport(status, { json: false });
		expect(output).toContain("\noff: devin, claude-code\n");
		expect(output).toContain("Runner exited with code 1 (restarts in 40 s)");
		expect(status.runnerProblems?.map(({ executor }) => executor)).toEqual([
			active.executor,
		]);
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

	test("an update waits for the last runner without signaling either child", () => {
		const f = setup();
		f.write([runner(), runner({ executor: "t3" })]);
		f.duties.tick();
		f.spawned[0]!.exit(RUNNER_UPDATE_EXIT_CODE);
		expect(f.duties.waitingForUpdate()).toBe(true);
		expect(f.spawned[1]!.signal).toBeUndefined();
		f.spawned[1]!.exit(RUNNER_UPDATE_EXIT_CODE);
		expect(f.duties.waitingForUpdate()).toBe(false);
	});

	test("discards malformed saved child records in both supervisor reads", () => {
		const f = setup();
		const duty = runner();
		mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
		for (const record of [
			[1],
			{ pid: "123" },
			{ pid: process.pid, startedAt: "1" },
		]) {
			writeFileSync(f.childFile(duty), JSON.stringify(record));
			expect(readRunnerChildRecord(f.env, duty)).toEqual({});
			expect(hasRetainedRunners(f.env)).toBe(false);
		}
	});

	test("adopts a child that outlived the previous supervisor instead of starting a second one", () => {
		const f = setup();
		f.write([runner()]);
		expect(hasRetainedRunners(f.env)).toBe(false);
		mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
		const record = JSON.stringify({
			pid: process.pid,
			startedAt: 1,
			identity: "fixture-process-identity",
		});
		writeFileSync(`${f.childFile(runner())}.tmp`, record);
		expect(hasRetainedRunners(f.env)).toBe(false);
		writeFileSync(f.childFile(runner()), record);
		expect(hasRetainedRunners(f.env)).toBe(true);
		reportVersion(runner(), process.pid);
		const lock = beginFileLock(
			join(config, "dispatchers", runnerKey(runner()), "lock"),
		);
		try {
			f.duties.tick();
			expect(f.spawned).toHaveLength(0);
			expect(f.lines[0]).toContain(
				`codex ${runnerKey(runner())} pid ${process.pid} adopted`,
			);
			expect(f.duties.status()[0]!.pid).toBe(process.pid);
		} finally {
			lock.release();
		}
	});

	test("retires a stale recorded runner and an unrecorded log owner before starting the current CLI", () => {
		const duty = runner();
		const orphan = 100_000;
		const signals: [number, NodeJS.Signals][] = [];
		const live = new Set([process.pid, orphan]);
		const f = setup({
			identity: (pid) => (live.has(pid) ? `birth-${pid}` : undefined),
			runnerLogOwners: () =>
				new Map([
					[runnerLogPath(f.env, duty), live.has(orphan) ? [orphan] : []],
				]),
			signalRunner: (pid, signal) => {
				signals.push([pid, signal]);
				if (signal === "SIGKILL") live.delete(pid);
			},
		});
		f.write([duty]);
		mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
		writeFileSync(
			f.childFile(duty),
			JSON.stringify({
				pid: process.pid,
				startedAt: 1,
				identity: `birth-${process.pid}`,
			}),
		);
		reportVersion(duty, process.pid, "0.1.0");
		f.duties.tick();
		expect(signals).toEqual([
			[orphan, "SIGTERM"],
			[process.pid, "SIGTERM"],
		]);
		expect(f.spawned).toHaveLength(0);

		// The recorded runner drains; the forgotten runner ignores SIGTERM.
		live.delete(process.pid);
		rmSync(f.childFile(duty));
		f.advance(39_999);
		f.duties.tick();
		expect(signals).toHaveLength(2);
		expect(f.spawned).toHaveLength(0);

		f.advance(1);
		f.duties.tick();
		expect(signals.at(-1)).toEqual([orphan, "SIGKILL"]);
		expect(f.spawned).toHaveLength(0);

		f.duties.tick();
		f.duties.tick();
		expect(f.spawned).toHaveLength(1);
		expect(f.spawned[0]?.args).toEqual(runnerServeArgs(duty));
	});

	test("a supervisor stop leaves a durable stop request for its replacement", () => {
		const signals: [number, NodeJS.Signals][] = [];
		const duty = runner();
		const f = setup({
			signalRunner: (pid, signal) => signals.push([pid, signal]),
		});
		f.write([duty]);
		mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
		writeFileSync(
			f.childFile(duty),
			JSON.stringify({
				pid: process.pid,
				startedAt: 1,
				identity: "fixture-process-identity",
			}),
		);
		reportVersion(duty, process.pid);
		const lock = beginFileLock(
			join(config, "dispatchers", runnerKey(duty), "lock"),
		);
		try {
			f.duties.tick();
			f.duties.stop();
		} finally {
			lock.release();
		}
		expect(signals).toEqual([[process.pid, "SIGTERM"]]);
		expect(
			JSON.parse(readFileSync(f.childFile(duty), "utf8")).stopRequestedAt,
		).toBe(f.now());
		const replacement = setup({
			signalRunner: (pid, signal) => signals.push([pid, signal]),
		});
		replacement.duties.tick();
		expect(replacement.duties.status()).toEqual([]);
		expect(replacement.spawned).toHaveLength(0);
		expect(signals).toHaveLength(1);
	});

	test("a live legacy or reused PID is held as unknown, never adopted or stopped", () => {
		for (const identity of [undefined, "old-process-identity"]) {
			const f = setup();
			f.write([runner()]);
			mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
			writeFileSync(
				f.childFile(runner()),
				JSON.stringify({ pid: process.pid, startedAt: 1, identity }),
			);
			f.duties.tick();
			expect(f.spawned).toHaveLength(0);
			expect(f.duties.status()).toEqual([]);
			expect(readDutyStatuses(f.env)[0]?.state).toBe("unknown");
			f.duties.stop();
			expect(existsSync(f.childFile(runner()))).toBe(true);
		}
	});

	test("a stopped runner that is still alive stays listed as stopping with its pid until it exits", () => {
		let exit: ((code: number, signal: null) => void) | undefined;
		const stops: string[] = [];
		const duty = runner();
		const key = runnerKey(duty);
		const f = setup({
			spawn: () => ({
				pid: 4242,
				onExit: (listener) => {
					exit = listener;
				},
				stop: (signal) => stops.push(signal),
			}),
		});
		f.write([duty]);
		f.duties.tick();
		f.duties.stop();

		expect(stops).toEqual(["SIGTERM"]);
		expect(f.duties.status()).toEqual([
			{ key, executor: "codex", pid: 4242, state: "stopping" },
		]);
		expect(JSON.parse(readFileSync(f.childFile(duty), "utf8"))).toMatchObject({
			pid: 4242,
			identity: "fixture-process-identity",
		});
		for (const line of f.lines.filter((l) => l.includes("codex")))
			expect(line).toContain(`codex ${key}`);
		expect(f.lines).toContain(
			`runners: codex ${key} pid 4242 stopping with the supervisor`,
		);

		exit!(0, null);
		expect(f.duties.status()).toEqual([]);
		expect(existsSync(f.childFile(duty))).toBe(false);
	});

	test("strict restart only signals a process whose identity matches the record", () => {
		const duty = runner();
		const env = { TEDIX_CONFIG_DIR: config };
		writeRunnerDuty(env, duty);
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
				expect(error).toHaveBeenLastCalledWith(
					"Could not verify the saved runner process.",
				);
				// Signal 0 only checks whether the PID exists.
				expect(kill.mock.calls).toEqual([[process.pid, 0]]);
			}
			writeRunnerChildRecord(env, duty, {
				pid: process.pid,
				identity: laneProcessIdentityFor(process.pid, duty),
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
		const env = { TEDIX_CONFIG_DIR: config };
		writeFileSync(
			join(config, RUNNERS_FILE),
			JSON.stringify({ version: 1, runners: [duty] }),
		);
		setLaneProcessReaders(
			(pid) => ({ pgid: pid, start: ["t"], argv: [duty.organization] }),
			() => homedir(),
		);
		const list = () => {
			const output = spyOn(console, "log").mockImplementation(() => {});
			try {
				expect(listRunners(env, { json: true })).toBe(0);
				return JSON.parse(output.mock.calls[0]![0]).runners[0];
			} finally {
				output.mockRestore();
			}
		};
		try {
			const identity = laneProcessIdentityFor(process.pid, duty);
			mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
			const record = join(
				config,
				"supervisor",
				"runners",
				`${runnerKey(duty)}.json`,
			);
			writeFileSync(
				record,
				JSON.stringify({
					pid: process.pid,
					startedAt: 1,
					identity,
					stopRequestedAt: 2,
				}),
			);
			expect(list()).toMatchObject({
				running: true,
				state: "stopping",
				pid: process.pid,
			});
			writeFileSync(
				record,
				JSON.stringify({ pid: process.pid, startedAt: 1, identity: "other" }),
			);
			expect(list()).toMatchObject({
				running: false,
				state: "unverified",
				pid: process.pid,
			});
			writeFileSync(
				record,
				JSON.stringify({ pid: 2 ** 22 + 1, startedAt: 1, identity }),
			);
			expect(list()).toMatchObject({
				running: false,
				state: "stopped",
				pid: null,
			});
		} finally {
			setLaneProcessReaders();
		}
	});
});

test("reinstall prints the saved custom lane key", () => {
	const env = { TEDIX_CONFIG_DIR: config };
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
		const saved = readRunnerDuties(env);
		expect(saved).toHaveLength(1);
		expect(saved[0]).toMatchObject({ key, repo: "/repo/updated" });
		expect(JSON.parse(output.mock.calls[0]![0])).toMatchObject({
			replaced: true,
			lane: key,
			duty: saved[0],
		});
	} finally {
		output.mockRestore();
	}
});

test("replacing a duty with an undefined key keeps the saved key", () => {
	const env = { TEDIX_CONFIG_DIR: config };
	const key = "1234567890abcdef";
	writeRunnerDuty(env, runner({ key }));
	writeRunnerDuty(env, runner({ key: undefined }));
	expect(readRunnerDuties(env)[0]?.key).toBe(key);
});

test("keeps the selected organization and workspace when dropping inherited identity", () => {
	const args = [
		"--executor",
		"codex",
		"--rules",
		"11111111-1111-4111-8111-111111111111",
	];
	const env = { TEDIX_WORKSPACE: "acme", TEDIX_ORGANIZATION: "org_acme" };
	expect(() =>
		parseServeOptions(
			[...args, "--organization", "org_acme", "--organization", "org_other"],
			env,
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
			env,
		),
	);
	const served = runnerServeArgs(duty);
	expect(
		runnerDutyFromServeOptions(
			parseServeOptions([...served.slice(0, 4), ...served.slice(6)], {}),
		),
	).toEqual(duty);
	expect(
		laneChildEnv({
			...env,
			CODEX_THREAD_ID: "parent",
			TEDIX_EXTERNAL_AGENT: "parent",
			TEDIX_TEST_SIGNIN_EMAIL: "check@example.test",
		}),
	).toEqual(env);
});

test("only an admitted Check lane gets the test sign-in address", () => {
	const check = { metadata: { reviewStep: "check" } };
	const keychain = () => "keychain@example.test";
	expect(
		checkLaneTestSignInEnv({ metadata: {} }, {}, keychain),
	).toBeUndefined();
	expect(
		checkLaneTestSignInEnv({ metadata: { reviewStep: "fix" } }, {}, keychain),
	).toBeUndefined();
	expect(checkLaneTestSignInEnv(check, {}, keychain)).toEqual({
		TEDIX_TEST_SIGNIN_EMAIL: "keychain@example.test",
	});
	expect(
		checkLaneTestSignInEnv(
			check,
			{ TEDIX_TEST_SIGNIN_EMAIL: " env@example.test " },
			() => {
				throw new Error("Keychain must not be read for an environment value");
			},
		),
	).toEqual({ TEDIX_TEST_SIGNIN_EMAIL: "env@example.test" });
	expect(
		checkLaneTestSignInEnv(check, {}, () => "not an address"),
	).toBeUndefined();
	expect(checkLaneTestSignInEnv(check, {}, () => undefined)).toBeUndefined();
});
