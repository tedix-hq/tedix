/// <reference types="bun-types" />
import { spyOn } from "bun:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { runnerReadiness } from "./runner-readiness";
import { readRunnerFile, setRunnerField } from "./runners-file";
import * as shell from "./shell";
import {
	currentRunnerHealth,
	type DispatcherHealthReport,
	loadStatus,
	localReporterId,
	problemsSince,
	readActiveRuns,
	readRunnerHealth,
	resolveRunnerOnlineStatus,
	runnerProblems,
} from "./status";

function statusDirectory(t: TestContext): string {
	const dir = mkdtempSync(join(tmpdir(), "tedix-status-test-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("loadStatus returns when the version and runner-list children hang", async (t) => {
	const dir = statusDirectory(t);
	const tedix = join(dir, "tedix");
	const configDir = spyOn(shell, "configDir").mockReturnValue(dir);
	const findTedix = spyOn(shell, "findTedix").mockReturnValue(tedix);
	const run = shell.run;
	const runCommand = spyOn(shell, "run").mockImplementation(
		(command, args, options) =>
			command === tedix
				? run(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
						// Exercise the real child timeout without waiting 20 seconds.
						timeoutMs: options?.timeoutMs && 50,
					})
				: run(command, args, options),
	);
	t.after(() => {
		runCommand.mockRestore();
		findTedix.mockRestore();
		configDir.mockRestore();
	});

	const status = await loadStatus(true);
	assert.equal(status.cliVersion, "");
	assert.deepEqual(status.notes, [
		"Could not read the list of apps from the Tedix command-line tool",
	]);
});

test("the runner file allows first run and explains malformed or unreadable settings", (t) => {
	const path = join(statusDirectory(t), "supervisor-runners.json");
	assert.deepEqual(readRunnerFile(path), { entries: [] });

	for (const [contents, message] of [
		['{"runners":', "The file is not in the expected format."],
		['{"runners":[null]}', "The file does not contain a valid list of apps."],
	] as const) {
		writeFileSync(path, contents);
		assert.deepEqual(readRunnerFile(path), {
			entries: [],
			problem: `Could not read ${path}: ${message}`,
		});
	}

	rmSync(path);
	mkdirSync(path);
	assert.deepEqual(readRunnerFile(path), {
		entries: [],
		problem: `Could not read ${path}: The path is a folder.`,
	});
});

test("editing a missing runner file reports that it could not be read", (t) => {
	const dir = statusDirectory(t);
	const configDir = spyOn(shell, "configDir").mockReturnValue(dir);
	t.after(() => configDir.mockRestore());

	assert.throws(() => setRunnerField(0, "enabled", false), {
		message: `Could not read ${join(dir, "supervisor-runners.json")}: The file does not exist.`,
	});
});

test("a failed runner file replacement preserves settings and removes the temporary file", (t) => {
	const dir = statusDirectory(t);
	const path = join(dir, "supervisor-runners.json");
	const original = '{"runners":[{"enabled":true}]}\n';
	writeFileSync(path, original);
	const configDir = spyOn(shell, "configDir").mockReturnValue(dir);
	const failure = new Error("Could not replace runner file");
	const rename = spyOn(fs, "renameSync").mockImplementation(() => {
		throw failure;
	});
	t.after(() => {
		rename.mockRestore();
		configDir.mockRestore();
	});

	assert.throws(
		() => setRunnerField(0, "enabled", false),
		(error) => error === failure,
	);
	assert.equal(fs.readFileSync(path, "utf8"), original);
	assert.deepEqual(fs.readdirSync(dir), ["supervisor-runners.json"]);
});

test("active runs use live receipts, including T3 turns observed by the dispatcher", async (t) => {
	const dir = statusDirectory(t);
	const runningAt = Date.parse("2026-11-28T13:20:00Z");
	const settlingAt = "2026-11-28T13:25:00Z";
	const preparingAt = "2026-11-28T13:27:00Z";
	const receipts = {
		"health-source.json": { pid: 1001 },
		"running-1.json": {
			phase: "running",
			pid: 1001,
			limitState: { startedAt: runningAt },
			routing: { at: "2026-11-28T13:19:00Z" },
		},
		"task-2.json": {
			itemId: "settling",
			title: "Save the result",
			phase: "settling",
			pid: 1002,
			telemetry: { startedAt: settlingAt },
		},
		"preparing-1.json": {
			phase: "preparing",
			pid: 1002,
			routing: { at: preparingAt },
		},
		"observed-1.json": {
			phase: "running",
			session: "t3:existing",
			t3Turn: { runId: "turn" },
		},
		"dead-1.json": { phase: "running", pid: 9999 },
		"failed-1.json": { phase: "failed", pid: 1001 },
	};
	for (const [name, receipt] of Object.entries(receipts)) {
		writeFileSync(join(dir, name), JSON.stringify(receipt));
	}

	const tasks = await readActiveRuns(
		dir,
		(pid) => pid === 1001 || pid === 1002,
	);
	const byItem = new Map(tasks.map((task) => [task.itemId, task]));
	assert.deepEqual([...byItem.keys()].sort(), [
		"observed",
		"preparing",
		"running",
		"settling",
	]);
	assert.equal(byItem.get("observed")?.executor, "t3");
	assert.equal(byItem.get("running")?.startedAt, runningAt);
	assert.equal(byItem.get("preparing")?.startedAt, Date.parse(preparingAt));
	const settling = byItem.get("settling");
	assert.equal(settling?.title, "Save the result");
	assert.equal(settling?.phase, "settling");
	assert.equal(settling?.startedAt, Date.parse(settlingAt));
	assert.equal(settling?.receipt, "task-2.json");
});

test("a deferred receipt reused for a retry becomes visible and liveness stays current", async (t) => {
	const dir = statusDirectory(t);
	const path = join(dir, "retry-1.json");
	writeFileSync(path, JSON.stringify({ phase: "deferred", pid: 42 }));
	assert.deepEqual(await readActiveRuns(dir, () => true), []);
	assert.deepEqual(await readActiveRuns(dir, () => true), []);
	const replacement = join(dir, "next");
	writeFileSync(replacement, JSON.stringify({ phase: "admitted", pid: 42 }));
	fs.renameSync(replacement, path);
	assert.equal((await readActiveRuns(dir, () => true))[0]?.phase, "admitted");
	assert.deepEqual(await readActiveRuns(dir, () => false), []);
	assert.equal((await readActiveRuns(dir, () => true)).length, 1);
});

test("runner health shows admission activity and gives standing rules problems priority", async (t) => {
	const dir = statusDirectory(t);
	const path = join(dir, "health-source.json");
	const startedAt = "2026-11-28T10:00:00Z";
	const lastAdmissionAt = "2026-11-28T11:30:00Z";
	const lastSuccessfulAdmissionPassAt = "2026-11-28T11:31:00Z";
	const health = {
		cliVersion: "0.38.2",
		startedAt,
		lastAdmissionAt,
		lastSuccessfulAdmissionPassAt,
		admissionPass: {
			problem: "No Work admitted for at least 3 consecutive passes",
		},
	};
	writeFileSync(path, JSON.stringify(health));
	assert.deepEqual(await readRunnerHealth(dir), {
		version: "0.38.2",
		startedAt: Date.parse(startedAt),
		lastAdmissionAt: Date.parse(lastAdmissionAt),
		lastSuccessfulAdmissionPassAt: Date.parse(lastSuccessfulAdmissionPassAt),
		problem: health.admissionPass.problem,
	});

	const rulesProblem = "Standing rules skill is paused";
	writeFileSync(path, JSON.stringify({ ...health, rulesProblem }));
	assert.equal((await readRunnerHealth(dir)).problem, rulesProblem);
});

test("a replacement keeps startup grace without using the old process's health", () => {
	const old = {
		pid: 1,
		startedAt: Date.parse("2026-11-28T10:00:00Z"),
		problem: "Codex is not signed in.",
	};
	const startedAt = Date.parse("2026-11-28T10:05:00Z");
	const replacement = currentRunnerHealth(old, 2, { pid: 2, startedAt });
	assert.equal(replacement.startedAt, startedAt);
	assert.equal(replacement.problem, undefined);
	assert.equal(
		currentRunnerHealth(old, 2, { pid: 1, startedAt }).startedAt,
		undefined,
	);
});

test("a replacement shows an earlier exit only as the previous cause", () => {
	const exited = {
		lastProblem: "Runner exited with code 1",
		problemSince: "2026-11-28T10:04:58Z",
		lastExitAt: "2026-11-28T10:04:58Z",
	};
	const exitedAt = Date.parse(exited.lastExitAt);
	const replacement = {
		running: true,
		startedAt: Date.parse("2026-11-28T10:05:00Z"),
	};
	const seenAt = Date.parse("2026-11-28T10:10:00Z");
	assert.deepEqual(runnerProblems(exited, {}, replacement, seenAt), {
		previousProblem: exited.lastProblem,
		problemAt: exitedAt,
	});
	assert.deepEqual(
		runnerProblems(
			exited,
			{ problem: "Codex is not signed in." },
			replacement,
			seenAt,
		),
		{ problem: "Codex is not signed in.", problemAt: seenAt },
	);
	assert.deepEqual(
		runnerProblems(
			{ lastProblem: "Overdue", problemSince: "2026-11-28T10:09:00Z" },
			{},
			replacement,
			seenAt,
		),
		{ problem: "Overdue", problemAt: seenAt },
	);
	assert.deepEqual(
		runnerProblems(exited, {}, { ...replacement, running: false }, seenAt),
		{ problem: exited.lastProblem, problemAt: exitedAt },
	);
});

test("Retry shows Starting until the new run fails, not the old run's error", () => {
	const at = (time: string) => Date.parse(`2026-12-26T03:${time}Z`);
	const iso = (time: string) => new Date(at(time)).toISOString();
	const supervisorStartedAt = at("58:33");
	const old = {
		pid: 1,
		startedAt: at("50:00"),
		problem: "Codex is not signed in.",
	};
	const stopped = {
		state: "unknown",
		lastRunAt: iso("49:59"),
		lastProblem: "Stop requested; active Work may still be draining",
		problemSince: iso("51:00"),
	};
	const show = (
		duty: Parameters<typeof runnerProblems>[0],
		health: Parameters<typeof currentRunnerHealth>[0],
		{ pid, seen = "58:34" }: { pid?: number; seen?: string } = {},
	) => {
		const child = { pid, startedAt: at("58:37") };
		const current = currentRunnerHealth(health, pid, child);
		const row = {
			index: 0,
			executor: "codex",
			organization: "org_example",
			enabled: true,
			running: pid !== undefined,
			startedAt: current.startedAt,
			pid,
			healthPid: current.pid,
		};
		const runners = problemsSince(
			[{ ...row, ...runnerProblems(duty, current, row, at(seen)) }],
			supervisorStartedAt,
		);
		return runnerReadiness({
			runners,
			paused: false,
			starting: false,
			running: true,
			retrying: false,
			supervisorStartedAt,
			now: at("58:50"),
		});
	};
	const starting = { state: "starting", problem: undefined } as const;
	// Before the new process, and a status read from before the Retry.
	assert.deepEqual(show(stopped, old), starting);
	assert.deepEqual(
		show({ ...stopped, state: "running" }, old, { pid: 1, seen: "58:30" }),
		starting,
	);
	// The new process runs; the old error is still in both files.
	const started = { ...stopped, state: "running", lastRunAt: iso("58:37") };
	assert.deepEqual(show(started, old, { pid: 2 }), starting);

	// The new run reports its own problem, or ends with or without one.
	const own = { pid: 2, startedAt: at("58:38"), problem: "Claude is missing." };
	assert.deepEqual(show(started, own, { pid: 2, seen: "58:40" }), {
		state: "attention",
		problem: own.problem,
	});
	const ended = {
		...started,
		state: "waiting",
		lastExitAt: iso("58:41"),
		lastProblem: "Runner exited with code 1",
	};
	assert.equal(show(ended, own).problem, own.problem);
	assert.deepEqual(show(ended, old), {
		state: "attention",
		problem: ended.lastProblem,
	});
});

test("the local reporter ID matches the CLI and distinguishes hosts and enrollments", () => {
	const host = "desktop.example";
	const root = "/home/example/.tedix/dispatchers";
	const reporterId = localReporterId(host, root);
	assert.equal(reporterId, "cc3fb920d49e314489975c1cff83fe09");
	assert.notEqual(reporterId, localReporterId("other.example", root));
	assert.notEqual(
		reporterId,
		localReporterId(host, "/home/example/.tedix-alt/dispatchers"),
	);
});

const runner = { key: "runner", executor: "claude-code" };
const now = Date.parse("2026-11-28T23:16:45Z");
const heartbeat = {
	reporterId: "this-mac",
	lane: runner.key,
	executor: runner.executor,
	running: true,
	observedAt: "2026-11-28T23:16:37Z",
	reportedAt: "2026-11-28T23:16:40Z",
} satisfies DispatcherHealthReport;
const options = { reporterId: heartbeat.reporterId, now };

test("the freshest matching heartbeat supplies readiness, timestamps, and plan usage", () => {
	const reading = {
		source: "sdk",
		observedAt: now - 60_000,
		plan: "max",
		windows: [{ name: "Weekly", usedPercent: 48.75, durationMinutes: 10080 }],
	};
	const local = {
		...heartbeat,
		duty: { planUsage: { "claude-code": reading } },
	};
	const older = {
		...heartbeat,
		stale: true,
		observedAt: "2026-11-28T23:05:00Z",
		reportedAt: "2026-11-28T23:05:03Z",
	};
	const newer = {
		...heartbeat,
		observedAt: "2026-11-28T23:16:44Z",
		reportedAt: "2026-11-28T23:16:45Z",
	};
	assert.deepEqual(resolveRunnerOnlineStatus([older, local], runner, options), {
		online: true,
		healthObservedAt: Date.parse(heartbeat.observedAt),
		reportedAt: Date.parse(heartbeat.reportedAt),
		planUsage: reading,
	});
	assert.equal(
		resolveRunnerOnlineStatus([local, newer], runner, options).planUsage,
		undefined,
	);
	assert.equal(
		resolveRunnerOnlineStatus([{ ...local, stale: true }], runner, options)
			.planUsage,
		undefined,
	);
});

test("a fresh heartbeat must match the reporter, lane, and executor", () => {
	for (const mismatch of [
		{ reporterId: "other-mac" },
		{ reporterId: undefined },
		{ lane: "other-runner" },
		{ executor: "opencode" },
	]) {
		assert.deepEqual(
			resolveRunnerOnlineStatus(
				[{ ...heartbeat, ...mismatch }],
				runner,
				options,
			),
			{ online: false },
		);
	}
});

test("old heartbeats stay offline but retain the latest timestamps", () => {
	const earlier = "2026-11-28T22:00:00Z";
	const latest = "2026-11-28T23:05:00Z";
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			[
				{ ...heartbeat, observedAt: earlier, reportedAt: earlier },
				{ ...heartbeat, observedAt: latest, reportedAt: latest },
			],
			runner,
			options,
		),
		{
			online: false,
			healthObservedAt: Date.parse(latest),
			reportedAt: Date.parse(latest),
		},
	);
});

test("a fresh heartbeat from before the runner restarted does not make it ready", () => {
	const prior = { ...heartbeat, observedAt: "2026-11-28T23:15:00Z" };
	const replacement = {
		...runner,
		startedAt: Date.parse("2026-11-28T23:16:00Z"),
	};
	assert.equal(
		resolveRunnerOnlineStatus([prior], replacement, options).online,
		false,
	);
});

test("a newer stopped heartbeat overrides an older running heartbeat", () => {
	const older = { ...heartbeat, observedAt: "2026-11-28T23:15:30Z" };
	assert.deepEqual(
		resolveRunnerOnlineStatus(
			[older, { ...heartbeat, running: false }],
			runner,
			options,
		),
		{
			online: false,
			healthObservedAt: Date.parse(heartbeat.observedAt),
			reportedAt: Date.parse(heartbeat.reportedAt),
		},
	);
});
