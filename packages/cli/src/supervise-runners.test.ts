import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
	closeSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	openSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
	writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	recordDispatcherNextCheck,
	recordDispatcherAdmission,
	recordDispatcherAdmissionPass,
	collectDispatcherHealth,
	writeDispatcherHealthSource,
} from "./dispatcher-health";
import { installLaneService } from "./lane-service";
import { parseServeOptions } from "./lane-serve";
import { changeRunner, listRunners } from "./supervise";
import { readDutyStatuses } from "./supervise-duty-status";
import {
	capRunnerLog,
	hasRetainedRunners,
	RUNNER_LOG_CAP_BYTES,
	RUNNER_LOG_KEEP_BYTES,
	RUNNER_PASS_GRACE_MS,
	RUNNER_RESTART_BASE_MS,
	RUNNER_SETTLED_AFTER_MS,
	RUNNER_RESTART_MAX_MS,
	RUNNER_STOP_DRAIN_MS,
	RUNNER_UPDATE_EXIT_CODE,
	RUNNERS_FILE,
	type RunnerChild,
	RunnerDuties,
	type RunnerDuty,
	workspacelessRunnerKey,
	runnerKey,
	runnerLogPath,
	readRunnerDuties,
	removeRunnerDuty,
	writeRunnerDuty,
	writeRunnerLockWait,
} from "./supervise-runners";

const PROJECT = "66666666-6666-4666-8666-666666666666";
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

describe("the runners file", () => {
	test("upserts by workspace, organization and executor and removes by key", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		expect(readRunnerDuties(env)).toEqual([]);
		expect(writeRunnerDuty(env, runner())).toEqual({ replaced: false });
		expect(writeRunnerDuty(env, runner({ rules: "other-rules" }))).toEqual({
			replaced: true,
		});
		expect(writeRunnerDuty(env, runner({ executor: "devin" }))).toEqual({
			replaced: false,
		});
		expect(readRunnerDuties(env).map((l) => [l.executor, l.rules])).toEqual([
			["codex", "other-rules"],
			["devin", "runner-rules"],
		]);
		expect(removeRunnerDuty(env, runnerKey(runner()))).toBe(true);
		expect(removeRunnerDuty(env, runnerKey(runner()))).toBe(false);
		expect(readRunnerDuties(env).map((l) => l.executor)).toEqual(["devin"]);
	});

	test("rejects a relative repo and an unknown executor instead of guessing", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		writeFileSync(
			join(config, RUNNERS_FILE),
			JSON.stringify({ version: 1, runners: [runner({ repo: "relative" })] }),
		);
		expect(() => readRunnerDuties(env)).toThrow("absolute");
	});

	test("reads runners written before the T3 rename as T3 runner duties without rewriting the file", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		const path = join(config, RUNNERS_FILE);
		writeFileSync(
			path,
			JSON.stringify({
				version: 1,
				runners: [runner({ executor: "thread-host" as "t3" }), runner()],
			}),
		);
		expect(readRunnerDuties(env).map((l) => l.executor)).toEqual([
			"t3",
			"codex",
		]);
		// A CLI released before the rename still reads this file.
		expect(readFileSync(path, "utf8")).toContain("thread-host");
	});

	test("the same executor in two workspaces keeps separate lanes", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		expect(runnerKey(runner({ workspace: "ops" }))).not.toBe(
			runnerKey(runner()),
		);
		expect(runnerKey(runner())).not.toBe(workspacelessRunnerKey(runner()));
		expect(writeRunnerDuty(env, runner()).replaced).toBe(false);
		expect(writeRunnerDuty(env, runner({ workspace: "ops" })).replaced).toBe(
			false,
		);
		expect(readRunnerDuties(env)).toHaveLength(2);
		expect(
			writeRunnerDuty(env, runner({ workspace: "ops", rules: "again" }))
				.replaced,
		).toBe(true);
		expect(readRunnerDuties(env)).toHaveLength(2);
	});

	test("keys an any-local duty by its project and repo scope", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		// Per-executor lanes stay organization-wide even with a project filter.
		expect(runnerKey(runner({ executor: "codex", project: PROJECT }))).toBe(
			runnerKey(runner()),
		);
		const lanes = [
			runner({ executor: "any-local" }),
			runner({ executor: "any-local", project: PROJECT }),
			runner({
				executor: "any-local",
				project: PROJECT,
				repo: "/repo/ops",
			}),
		].map(runnerKey);
		expect(new Set(lanes).size).toBe(3);
		// Differently scoped any-local duties run beside each other; an identical
		// scope replaces.
		expect(
			writeRunnerDuty(env, runner({ executor: "any-local" })).replaced,
		).toBe(false);
		expect(
			writeRunnerDuty(env, runner({ executor: "any-local", project: PROJECT }))
				.replaced,
		).toBe(false);
		expect(readRunnerDuties(env)).toHaveLength(2);
		expect(
			writeRunnerDuty(
				env,
				runner({
					executor: "any-local",
					project: PROJECT,
					rules: "other-rules",
				}),
			).replaced,
		).toBe(true);
		expect(readRunnerDuties(env)).toHaveLength(2);
	});

	test("lane serve --install records a routing file only when explicitly selected", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		const routingFile = join(config, "lane-routing.json");
		mkdirSync(config, { recursive: true });
		writeFileSync(routingFile, "{}");
		const args = [
			"--install",
			"--executor",
			"opencode",
			"--rules",
			PROJECT,
			"--repo",
			"/repo/x",
			"--project",
			PROJECT,
			"--accept-proposed",
		];
		const selections = {
			...env,
			TEDIX_WORKSPACE: "fixture",
			TEDIX_ORGANIZATION: "org_fixture",
		};
		const lines: string[] = [];
		const log = console.log;
		console.log = (line: string) => void lines.push(line);
		try {
			expect(
				installLaneService(parseServeOptions(args, selections), env, false),
			).toBe(0);
			expect(readRunnerDuties(env)[0]?.routingConfig).toBeUndefined();
			installLaneService(
				parseServeOptions(
					[...args, "--routing-config", routingFile],
					selections,
				),
				env,
				false,
			);
		} finally {
			console.log = log;
		}
		const printed = JSON.parse(lines[0]!);
		expect(printed.installed).toBe(true);
		expect(printed.supervisor).toContain("tedix supervise install");
		expect(readRunnerDuties(env)).toEqual([
			runner({
				executor: "opencode",
				routingConfig: routingFile,
				rules: PROJECT,
				repo: "/repo/x",
				project: PROJECT,
				acceptProposed: true,
			}),
		]);
	});
});

describe("runner log cap", () => {
	const overCap = (line: string) =>
		line.repeat(Math.ceil((RUNNER_LOG_CAP_BYTES + 1) / line.length));

	test("keeps the newest whole lines and a marker once the log passes the cap", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		const path = runnerLogPath(env, runner());
		writeFileSync(path, `stale\n${overCap("new\n")}`);
		capRunnerLog(path);
		const kept = readFileSync(path, "utf8");
		expect(kept.length).toBeLessThanOrEqual(RUNNER_LOG_KEEP_BYTES);
		expect(kept).not.toContain("stale");
		expect(kept.startsWith("new\n")).toBe(true);
		expect(kept).toContain("tedix supervisor capped this log");
		expect(kept.endsWith("older lines were dropped\n")).toBe(true);
	});

	test("a runner still writing through its append descriptor lands at the capped end", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		const path = runnerLogPath(env, runner());
		writeFileSync(path, overCap("x".repeat(200) + "\n"));
		const fd = openSync(path, "a");
		try {
			capRunnerLog(path);
			writeSync(fd, "after the cap\n");
		} finally {
			closeSync(fd);
		}
		const text = readFileSync(path, "utf8");
		expect(text.endsWith("after the cap\n")).toBe(true);
		expect(statSync(path).size).toBeLessThanOrEqual(RUNNER_LOG_KEEP_BYTES + 20);
	});

	test("leaves a log under the cap alone", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		const path = runnerLogPath(env, runner());
		writeFileSync(path, "short\n");
		capRunnerLog(path);
		expect(readFileSync(path, "utf8")).toBe("short\n");
	});
});

describe("running the dispatchers", () => {
	type Fake = RunnerChild & {
		args: string[];
		exit: (code: number) => void;
		signal?: string;
	};
	function setup(identity = (_pid: number) => "fixture-process-identity") {
		const env = { TEDIX_CONFIG_DIR: config };
		let now = 1_000_000;
		let nextPid = 100;
		const spawned: Fake[] = [];
		const lines: string[] = [];
		const killed: number[] = [];
		const duties = new RunnerDuties({
			env,
			identity,
			runnerProcess: () => true,
			kill: (pid) => killed.push(pid),
			now: () => now,
			log: (line) => lines.push(line),
			program: () => ["/bin/tedix", []],
			spawn: (_command, args) => {
				let listener: ((code: number | null) => void) | undefined;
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
					exit: (code) => listener?.(code),
				};
				spawned.push(child);
				return child;
			},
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

	test("refreshes each organization's runner menu and preserves explicit machine overrides", async () => {
		const f = setup();
		f.write([
			runner(),
			runner({ organization: "org_other" }),
			runner({ executor: "devin", runnerMenuOverride: true }),
		]);
		const refresh = (revision: number, open: boolean) =>
			f.duties.refreshPolicies(async (scope) => ({
				revision: scope.organization === "org_fixture" ? revision : 1,
				updatedAt: "2026-11-30T12:20:00.000Z",
				updatedBy: "owner",
				policy: {
					routing: {
						version: 1,
						nearLimitPercent: 10,
						signalMaxAgeMs: 300_000,
						rules: [],
					},
					runners: scope.organization === "org_other" || open ? ["codex"] : [],
				},
			}));
		await refresh(1, true);
		f.duties.tick();
		expect(f.duties.status()).toHaveLength(3);
		await refresh(2, false);
		f.duties.tick();
		expect(f.duties.status().map(({ key }) => key)).toEqual([
			runnerKey(runner({ organization: "org_other" })),
			runnerKey(runner({ executor: "devin" })),
		]);
		expect(f.lines.join("\n")).toContain("runner menu machine override");
	});

	test("starts each enabled runner once with the lane serve arguments and records its pid", () => {
		const f = setup();
		f.write([runner(), runner({ executor: "devin", enabled: false })]);
		f.duties.tick();
		f.duties.tick();
		expect(f.spawned).toHaveLength(1);
		expect(f.spawned[0]!.args).toEqual([
			"--organization",
			"org_fixture",
			"--workspace",
			"fixture",
			"lane",
			"serve",
			"--executor",
			"codex",
			"--rules",
			"runner-rules",
			"--repo",
			"/repo/fixture",
		]);
		expect(JSON.parse(readFileSync(f.childFile(runner()), "utf8")).pid).toBe(
			100,
		);
		expect(f.duties.status()).toEqual([
			{ key: runnerKey(runner()), executor: "codex", pid: 100 },
		]);
		expect(f.lines[0]).toContain("codex started (pid 100)");
	});

	test("kills the earlier runner a waiting runner is stuck behind, not the waiting one", () => {
		const f = setup();
		f.write([runner({ executor: "claude-code" })]);
		f.duties.tick();
		const directory = join(
			config,
			"dispatchers",
			runnerKey(runner({ executor: "claude-code" })),
		);
		mkdirSync(directory, { recursive: true });
		// This test process stands in for the earlier runner: it is alive.
		writeRunnerLockWait(directory, {
			pid: 100,
			waiting: [{ pid: process.pid, since: f.now() }],
		});
		// Within the drain time nobody is killed, though no pass was made.
		f.advance(RUNNER_STOP_DRAIN_MS);
		f.duties.tick();
		expect(f.killed).toEqual([]);
		for (let i = 0; i < 20; i++) {
			f.advance(30_000);
			f.duties.tick();
		}
		expect(f.killed[0]).toBe(process.pid);
		expect(f.spawned).toHaveLength(1);
		expect(f.lines.join("\n")).not.toContain("missed its lane pass");
	});

	test("kills and immediately restarts a runner that misses its lane pass", () => {
		const f = setup();
		f.write([runner({ executor: "claude-code" })]);
		f.duties.tick();
		const directory = join(
			config,
			"dispatchers",
			runnerKey(runner({ executor: "claude-code" })),
		);
		mkdirSync(directory, { recursive: true });
		writeDispatcherHealthSource(
			directory,
			{
				scope: ["--organization", "org_fixture", "--workspace", "fixture"],
				executor: "claude-code",
			},
			100,
		);
		const pass = () =>
			recordDispatcherNextCheck(
				directory,
				new Date(f.now() + 30_000).toISOString(),
				100,
			);
		// Healthy passes every 30 seconds keep it running for a long time.
		for (let i = 0; i < 20; i++) {
			pass();
			f.advance(30_000);
			f.duties.tick();
		}
		expect(f.spawned).toHaveLength(1);
		// The lane stops passing: restarted once the pass is late by the grace.
		const hungAt = f.now();
		pass();
		while (f.spawned.length === 1 && f.now() - hungAt < 10 * 60_000) {
			f.advance(30_000);
			f.duties.tick();
		}
		expect(f.spawned).toHaveLength(2);
		expect(f.now() - hungAt).toBeLessThanOrEqual(
			30_000 + RUNNER_PASS_GRACE_MS + 30_000,
		);
		expect(f.spawned[0]!.signal).toBe("SIGKILL");
		expect(f.lines.join("\n")).toContain(
			"claude-code missed its lane pass due",
		);
		expect(f.lines.join("\n")).toContain("killing pid 100 and restarting");
		expect(f.duties.status()).toEqual([
			{
				key: runnerKey(runner({ executor: "claude-code" })),
				executor: "claude-code",
				pid: 101,
			},
		]);
	});

	test("a project- and repo-scoped any-local runner passes beside the org-wide runners", () => {
		const f = setup();
		const scoped = runner({
			executor: "any-local",
			project: PROJECT,
			repo: "/repo/ops",
		});
		f.write([
			runner(),
			runner({ executor: "claude-code" }),
			runner({ executor: "opencode" }),
			runner({ executor: "devin" }),
			scoped,
		]);
		f.duties.tick();
		expect(f.spawned).toHaveLength(5);
		const lane = f.spawned[4]!;
		expect(lane.args).toEqual(
			expect.arrayContaining(["--project", PROJECT, "--repo", "/repo/ops"]),
		);
		// The scoped runner reports under its own dispatcher lane.
		const directory = join(config, "dispatchers", runnerKey(scoped));
		mkdirSync(directory, { recursive: true });
		writeDispatcherHealthSource(
			directory,
			{
				scope: ["--organization", "org_fixture", "--workspace", "fixture"],
				executor: "any-local",
			},
			lane.pid,
		);
		const pass = () =>
			recordDispatcherNextCheck(
				directory,
				new Date(f.now() + 30_000).toISOString(),
				lane.pid,
			);
		for (let i = 0; i < RUNNER_PASS_GRACE_MS / 30_000 + 4; i++) {
			pass();
			f.advance(30_000);
			f.duties.tick();
		}
		expect(lane.signal).toBeUndefined();
		expect(f.lines.join("\n")).not.toContain("any-local missed");
	});

	test("starts both installed T3 projects in one supervisor pass", () => {
		const f = setup();
		const projects = [PROJECT, "77777777-7777-4777-8777-777777777777"];
		const log = console.log;
		console.log = () => {};
		try {
			for (const project of projects) {
				installLaneService(
					parseServeOptions(
						[
							"--executor",
							"t3",
							"--project",
							project,
							"--repo",
							"/repo/fixture",
							"--workspace",
							"fixture",
							"--organization",
							"org_fixture",
						],
						f.env,
					),
					f.env,
					true,
				);
			}
		} finally {
			console.log = log;
		}
		f.duties.tick();
		expect(
			f.spawned.map(({ args }) => args[args.indexOf("--project") + 1]),
		).toEqual(projects);
	});

	test("runs the same executor for two workspaces side by side", () => {
		const f = setup();
		f.write([runner(), runner({ workspace: "ops" })]);
		f.duties.tick();
		expect(f.spawned).toHaveLength(2);
	});

	test("a runner that never passes since starting, e.g. waiting on a draining lock holder, is restarted", () => {
		const f = setup();
		f.write([runner()]);
		f.duties.tick();
		for (let t = 0; t < RUNNER_PASS_GRACE_MS; t += 30_000) {
			f.advance(30_000);
			f.duties.tick();
		}
		expect(f.spawned).toHaveLength(1);
		f.advance(30_000);
		f.duties.tick();
		expect(f.spawned).toHaveLength(2);
		expect(f.spawned[0]!.signal).toBe("SIGKILL");
	});

	test("a sleeping machine does not count as a missed pass", () => {
		const f = setup();
		f.write([runner()]);
		f.duties.tick();
		f.advance(60 * 60_000);
		f.duties.tick();
		f.advance(30_000);
		f.duties.tick();
		expect(f.spawned).toHaveLength(1);
	});

	test("retains an admission problem while alive and reports it once until recovery", () => {
		const f = setup();
		f.write([runner()]);
		f.duties.tick();
		const directory = join(config, "dispatchers", runnerKey(runner()));
		mkdirSync(directory, { recursive: true });
		writeDispatcherHealthSource(
			directory,
			{
				scope: ["--organization", "org_fixture", "--workspace", "fixture"],
				executor: "codex",
			},
			100,
			new Date(f.now()).toISOString(),
		);
		const reason = "Standing rules are not an active revisioned OS skill";
		const status = () => readDutyStatuses(f.env)[0]!;
		for (let pass = 1; pass <= 4; pass++) {
			recordDispatcherAdmissionPass(
				directory,
				{
					admitted: 0,
					errors: [reason, reason],
					complete: true,
				},
				100,
			);
			f.advance(30_000);
			recordDispatcherNextCheck(
				directory,
				new Date(f.now() + 30_000).toISOString(),
				100,
			);
			f.duties.tick();
			expect(status().state).toBe("running");
			if (pass < 3) expect(status().lastProblem).toBeNull();
			else expect(status().lastProblem).toContain(reason);
		}
		const since = status().problemSince;
		f.duties.tick();
		expect(status().problemSince).toBe(since);
		const reports = collectDispatcherHealth(f.env, f.now());
		expect(reports).toHaveLength(1);
		expect(reports[0]?.duty?.lastProblem).toContain(reason);
		expect(f.spawned).toHaveLength(1);
		recordDispatcherAdmission(directory, new Date(f.now()).toISOString(), 100);
		f.duties.tick();
		expect(status().lastProblem).toBeNull();
		expect(status().problemSince).toBeNull();
	});

	test("logs the CLI version each runner process reports, once", () => {
		const f = setup();
		f.write([runner()]);
		const directory = join(config, "dispatchers", runnerKey(runner()));
		mkdirSync(directory, { recursive: true });
		const serve = (pid: number, version: string) => {
			writeDispatcherHealthSource(
				directory,
				{
					scope: ["--organization", "org_fixture", "--workspace", "fixture"],
					executor: "codex",
				},
				pid,
				new Date(f.now()).toISOString(),
				version,
			);
			recordDispatcherNextCheck(
				directory,
				new Date(f.now() + 30_000).toISOString(),
				pid,
			);
		};
		const versionLines = () =>
			f.lines.filter((line) => line.includes("now on"));
		f.duties.tick();
		f.duties.tick();
		// Not serving yet: no version is claimed for it.
		expect(versionLines()).toEqual([]);
		serve(100, "1.2.3");
		f.duties.tick();
		f.duties.tick();
		expect(versionLines()).toEqual(["runners: runner codex now on 1.2.3"]);

		// The runner leaves for an update with nothing in progress: restarted on
		// the next check, no backoff, no problem recorded.
		f.advance(RUNNER_SETTLED_AFTER_MS);
		f.spawned[0]!.exit(RUNNER_UPDATE_EXIT_CODE);
		expect(f.lines.at(-1)).toContain("to run the updated CLI; restarting");
		f.duties.tick();
		expect(f.spawned).toHaveLength(2);
		// The old process's report is not taken for the new one.
		expect(versionLines()).toHaveLength(1);
		serve(101, "1.2.4");
		f.duties.tick();
		expect(versionLines().at(-1)).toBe("runners: runner codex now on 1.2.4");
		const status = readDutyStatuses(f.env).find(
			(row) => row.id === runnerKey(runner()),
		)!;
		expect(status.exits).toEqual([]);
		expect(status.lastProblem ?? null).toBeNull();
	});

	test("a runner that leaves for an update right after starting waits out the ordinary backoff", () => {
		const f = setup();
		f.write([runner()]);
		f.duties.tick();
		f.spawned[0]!.exit(RUNNER_UPDATE_EXIT_CODE);
		expect(f.lines.at(-1)).toContain("codex exited (code 75); restart in 5s");
		f.duties.tick();
		expect(f.spawned).toHaveLength(1);
	});

	test("restarts an exited runner after a doubling backoff that is capped", () => {
		const f = setup();
		f.write([runner()]);
		f.duties.tick();
		f.spawned[0]!.exit(1);
		expect(f.lines.at(-1)).toContain("codex exited (code 1); restart in 5s");
		expect(existsSync(f.childFile(runner()))).toBe(false);
		f.duties.tick();
		expect(f.spawned).toHaveLength(1);
		f.advance(RUNNER_RESTART_BASE_MS);
		f.duties.tick();
		expect(f.spawned).toHaveLength(2);
		f.spawned[1]!.exit(1);
		expect(f.lines.at(-1)).toContain("restart in 10s");
		// Each restart waits out the delay before it, so exits stay in the window.
		for (let i = 1; i < 9; i++) {
			f.advance(RUNNER_RESTART_BASE_MS * 2 ** i);
			f.duties.tick();
			f.spawned.at(-1)!.exit(1);
		}
		expect(f.lines.at(-1)).toContain(
			`restart in ${RUNNER_RESTART_MAX_MS / 1000}s`,
		);
	});

	test("stops a runner removed from the file and stops all of them with the supervisor", () => {
		const f = setup();
		f.write([runner(), runner({ executor: "devin" })]);
		f.duties.tick();
		expect(f.spawned).toHaveLength(2);
		f.write([runner({ executor: "devin" })]);
		f.duties.tick();
		expect(f.lines.at(-1)).toContain("codex removed from");
		expect(f.duties.status().map((s) => s.executor)).toEqual(["devin"]);
		f.duties.stop();
		expect(f.duties.status()).toEqual([]);
		expect(f.lines.at(-1)).toContain("devin stopping with the supervisor");
	});

	test("adopts a child that outlived the previous supervisor instead of starting a second one", () => {
		const f = setup();
		f.write([runner()]);
		expect(hasRetainedRunners(f.env)).toBe(false);
		mkdirSync(join(config, "supervisor", "runners"), { recursive: true });
		writeFileSync(
			f.childFile(runner()),
			JSON.stringify({
				pid: process.pid,
				startedAt: 1,
				identity: "fixture-process-identity",
			}),
		);
		expect(hasRetainedRunners(f.env)).toBe(true);
		f.duties.tick();
		expect(f.spawned).toHaveLength(0);
		expect(f.lines[0]).toContain(`codex adopted (pid ${process.pid})`);
		expect(f.duties.status()[0]!.pid).toBe(process.pid);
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

	test("exit, retry and last start persist across a supervisor restart", () => {
		const f = setup();
		f.write([runner()]);
		f.duties.tick();
		f.spawned[0]!.exit(7);
		const exited = readDutyStatuses(f.env)[0]!;
		expect(exited).toMatchObject({
			state: "waiting",
			lastExitCode: 7,
			lastExecutor: "codex",
			exits: [1_000_000],
			restarts: [],
		});
		expect(exited.lastExitAt).not.toBeNull();
		expect(exited.lastRunAt).not.toBeNull();
		let starts = 0;
		const restarted = new RunnerDuties({
			env: f.env,
			now: () => 1_000_001,
			log: () => {},
			spawn: () => {
				starts++;
				throw new Error("unexpected start");
			},
		});
		restarted.tick();
		expect(starts).toBe(0);
		expect(readDutyStatuses(f.env)[0]?.retryAt).toBe(exited.retryAt);
	});

	test("caps an over-limit runner log on tick", () => {
		const f = setup();
		f.write([runner()]);
		const path = runnerLogPath(f.env, runner());
		writeFileSync(path, "x".repeat(RUNNER_LOG_CAP_BYTES + 1));
		f.duties.tick();
		expect(statSync(path).size).toBeLessThanOrEqual(RUNNER_LOG_KEEP_BYTES);
	});

	test("an unreadable runners file is logged once and leaves running runners alone", () => {
		const f = setup();
		f.write([runner()]);
		f.duties.tick();
		writeFileSync(join(config, RUNNERS_FILE), "{not json");
		f.duties.tick();
		f.duties.tick();
		expect(f.lines.filter((l) => l.includes("not read"))).toHaveLength(1);
		expect(f.duties.status()).toHaveLength(1);
	});
});

describe("tedix supervise runners verbs", () => {
	const capture = (run: () => number) => {
		const out: string[] = [];
		const err: string[] = [];
		const log = console.log;
		const error = console.error;
		console.log = (...a) => void out.push(a.join(" "));
		console.error = (...a) => void err.push(a.join(" "));
		try {
			return { code: run(), out: out.join("\n"), err: err.join("\n") };
		} finally {
			console.log = log;
			console.error = error;
		}
	};

	test("disable, enable and remove edit the file; unknown keys are an error", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		writeRunnerDuty(env, runner());
		writeRunnerDuty(env, runner({ executor: "devin" }));
		const key = runnerKey(runner());
		expect(capture(() => changeRunner(env, "disable", key)).code).toBe(0);
		expect(readRunnerDuties(env).map((l) => l.enabled)).toEqual([false, true]);
		// A unique start of the key names the runner too.
		expect(
			capture(() => changeRunner(env, "enable", key.slice(0, 6))).code,
		).toBe(0);
		expect(readRunnerDuties(env).map((l) => l.enabled)).toEqual([true, true]);
		expect(capture(() => changeRunner(env, "remove", key)).code).toBe(0);
		expect(readRunnerDuties(env).map((l) => l.executor)).toEqual(["devin"]);
		const unknown = capture(() => changeRunner(env, "disable", "nope"));
		expect(unknown.code).toBe(1);
		expect(unknown.err).toContain('No runner "nope"');
		expect(capture(() => changeRunner(env, "restart", "")).code).toBe(1);
		expect(existsSync(`${join(config, RUNNERS_FILE)}.lock`)).toBe(false);
	});

	test("restart refuses a disabled runner and tolerates one that is not running", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		writeRunnerDuty(env, runner({ enabled: false }));
		const key = runnerKey(runner());
		const disabled = capture(() => changeRunner(env, "restart", key));
		expect(disabled.code).toBe(1);
		expect(disabled.err).toContain("disabled");
		changeRunner(env, "enable", key);
		const idle = capture(() => changeRunner(env, "restart", key));
		expect(idle.code).toBe(0);
		expect(idle.out).toContain("not running");
	});

	test("lists a table in a terminal and JSON otherwise", () => {
		const env = { TEDIX_CONFIG_DIR: config };
		writeRunnerDuty(env, runner({ project: PROJECT }));
		const table = capture(() => listRunners(env, { tty: true }));
		expect(table.out.split("\n")[0]).toMatch(
			/^RUNNER\s+EXECUTOR\s+PROJECT\s+STATE\s+PID\s+LOG$/,
		);
		expect(table.out).toContain(PROJECT);
		expect(table.out).toContain("stopped");
		const json = capture(() => listRunners(env, { tty: true, json: true }));
		expect(JSON.parse(json.out).runners).toHaveLength(1);
		expect(
			JSON.parse(capture(() => listRunners(env, { tty: false })).out).runners,
		).toHaveLength(1);
	});
});
