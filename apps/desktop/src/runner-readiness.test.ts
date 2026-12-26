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
	starting: false,
	running: true,
	retrying: false,
	supervisorStartedAt: now - 2_000,
	now,
};

test("either a successful task check or a fresh online report establishes readiness", () => {
	for (const evidence of [
		{ lastSuccessfulAdmissionPassAt: now - 500 },
		{ online: true, healthObservedAt: now - 500 },
	])
		assert.equal(
			runnerReadiness({ ...base, runners: [runner(evidence)] }).state,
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

test("an unready runner gets a diagnosis when its grace period expires", () => {
	const pending = { ...base, runners: [runner({ startedAt: now })] };
	const deadline = now + RUNNER_STARTUP_GRACE_MS;
	assert.equal(
		runnerReadiness({ ...pending, now: deadline - 1 }).state,
		"starting",
	);
	const late = runnerReadiness({ ...pending, now: deadline });
	assert.equal(late.state, "attention");
	assert.ok(late.problem);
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

test("a stopped supervisor needs action unless retrying, and its cause survives restart", () => {
	const cause = "Supervisor exited with code 1";
	const stopped = {
		...base,
		running: false,
		supervisorProblem: cause,
		runners: [],
	};
	assert.equal(runnerReadiness(stopped).state, "attention");
	assert.deepEqual(runnerReadiness({ ...stopped, retrying: true }), {
		state: "retrying",
		problem: cause,
	});
	assert.deepEqual(runnerReadiness({ ...stopped, starting: true }), {
		state: "starting",
	});
	const restart = runnerReadiness({
		...base,
		lastFailure: cause,
		runners: [runner()],
	});
	assert.ok(restart.problem?.includes(cause));
});

test("a replacement keeps the runner's exit cause through startup and timeout", () => {
	const cause = "Runner exited with code 1";
	const restart = { ...base, runners: [runner({ previousProblem: cause })] };
	const starting = runnerReadiness(restart);
	assert.equal(starting.state, "starting");
	assert.ok(starting.problem?.includes(cause));
	assert.deepEqual(
		runnerReadiness({ ...restart, now: now + RUNNER_STARTUP_GRACE_MS }),
		{ state: "attention", problem: cause },
	);
});

test("pause wins over retries and runner failures", () => {
	assert.deepEqual(
		runnerReadiness({
			...base,
			paused: true,
			retrying: true,
			runners: [runner({ running: false, problem: "x" })],
		}),
		{ state: "paused" },
	);
});

test("a stopped supervisor is a problem only when an agent is turned on", () => {
	const stopped = { ...base, running: false };
	assert.deepEqual(runnerReadiness({ ...stopped, runners: [] }), {
		state: "ready",
	});
	assert.equal(
		runnerReadiness({ ...stopped, runners: [runner()] }).state,
		"attention",
	);
});
