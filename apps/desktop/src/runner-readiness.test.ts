/// <reference types="bun-types" />
import assert from "node:assert/strict";
import { test } from "node:test";
import { RUNNER_STARTUP_GRACE_MS, runnerReadiness } from "./runner-readiness";
import type { RunnerRow } from "./status";

const now = 1_000_000;
const runner = (row: Partial<RunnerRow> = {}): RunnerRow => ({
	index: 0,
	executor: "codex",
	organization: "org_example",
	enabled: true,
	running: true,
	startedAt: now - 1_000,
	...row,
});
const base = {
	paused: false,
	running: true,
	retrying: false,
	supervisorStartedAt: now - 2_000,
	now,
};

test("a spawned runner is starting until its first task check, then ready", () => {
	assert.equal(
		runnerReadiness({ ...base, runners: [runner()] }).state,
		"starting",
	);
	assert.equal(
		runnerReadiness({
			...base,
			runners: [runner({ lastSuccessfulAdmissionPassAt: now - 500 })],
		}).state,
		"ready",
	);
	assert.equal(
		runnerReadiness({
			...base,
			runners: [runner({ online: true, healthObservedAt: now - 500 })],
		}).state,
		"ready",
	);
});

test("only the current runner process's evidence counts as ready", () => {
	for (const replaced of [
		{ lastSuccessfulAdmissionPassAt: now - 5_000 },
		{ online: true, healthObservedAt: now - 2_000 },
		{ pid: 2, healthPid: 1, lastSuccessfulAdmissionPassAt: now - 500 },
		{ startedAt: undefined, lastSuccessfulAdmissionPassAt: now - 500 },
	])
		assert.equal(
			runnerReadiness({ ...base, runners: [runner(replaced)] }).state,
			"starting",
		);
});

test("a runner that stays unready past the grace period needs action", () => {
	const late = runnerReadiness({
		...base,
		supervisorStartedAt: now - RUNNER_STARTUP_GRACE_MS - 1,
		runners: [runner({ startedAt: now - RUNNER_STARTUP_GRACE_MS - 1 })],
	});
	assert.equal(late.state, "attention");
	assert.match(late.problem ?? "", /first task check/);
});

test("a runner's own health problem is kept as the cause", () => {
	const failing = runnerReadiness({
		...base,
		runners: [runner({ running: false, problem: "Codex is not signed in." })],
	});
	assert.deepEqual(failing, {
		state: "attention",
		problem: "Codex is not signed in.",
	});
});

test("retrying keeps the supervisor's exit, and starting again keeps it too", () => {
	assert.deepEqual(
		runnerReadiness({
			...base,
			running: false,
			retrying: true,
			supervisorProblem:
				"tedix supervise ended (exit 1). It starts again in 5 seconds.",
			runners: [runner({ running: false })],
		}),
		{
			state: "retrying",
			problem: "tedix supervise ended (exit 1). It starts again in 5 seconds.",
		},
	);
	assert.match(
		runnerReadiness({
			...base,
			lastFailure: "tedix supervise ended (exit 1).",
			runners: [runner()],
		}).problem ?? "",
		/^Starting again after: tedix supervise ended \(exit 1\)/,
	);
	const replaced = runner({ previousProblem: "Runner exited with code 1" });
	assert.deepEqual(runnerReadiness({ ...base, runners: [replaced] }), {
		state: "starting",
		problem: "Starting again after: Runner exited with code 1",
	});
	assert.deepEqual(
		runnerReadiness({
			...base,
			now: now + RUNNER_STARTUP_GRACE_MS,
			runners: [replaced],
		}),
		{ state: "attention", problem: "Runner exited with code 1" },
	);
});

test("pause wins over every failure, and a stopped supervisor needs action", () => {
	assert.deepEqual(
		runnerReadiness({
			...base,
			paused: true,
			retrying: true,
			runners: [runner({ running: false, problem: "x" })],
		}),
		{ state: "paused" },
	);
	assert.equal(
		runnerReadiness({
			...base,
			running: false,
			supervisorProblem: "It ended 6 times in a row while starting.",
			runners: [runner({ running: false })],
		}).state,
		"attention",
	);
});
