import assert from "node:assert/strict";
import { test } from "node:test";
import {
	formatDuration,
	RUNNER_INACTIVE_AFTER_MS,
	runnerAttentionRows,
	runningTaskSummary,
	summarizeRunnerProblem,
	taskPhaseLabel,
} from "./this-mac-view";

const EXECUTORS = {
	codex: "Codex",
	"claude-code": "Claude Code",
	opencode: "OpenCode",
};

test("runningTaskSummary formats agent, phase, and elapsed duration", () => {
	const now = Date.parse("2026-11-28T13:30:00.000Z");
	assert.equal(taskPhaseLabel("preparing"), "Preparing");
	assert.equal(taskPhaseLabel("admitted"), "Starting");
	assert.equal(taskPhaseLabel("running"), "Running");
	assert.equal(taskPhaseLabel("settling"), "Finishing");

	assert.equal(formatDuration(15_000), "< 1 min");
	assert.equal(formatDuration(4 * 60_000), "4 min");
	assert.equal(formatDuration(60 * 60_000), "1h");
	assert.equal(formatDuration(72 * 60_000), "1h 12m");

	assert.equal(
		runningTaskSummary(
			{
				itemId: "3a60ab2b-670a-4240-b5b7-ac92015d02d9",
				executor: "opencode",
				phase: "running",
				startedAt: now - 4 * 60_000,
			},
			EXECUTORS,
			now,
		),
		"OpenCode · Running · 4 min",
	);
	assert.equal(
		runningTaskSummary(
			{
				itemId: "3a60ab2b-670a-4240-b5b7-ac92015d02d9",
				executor: "codex",
				phase: "settling",
				startedAt: now - 20_000,
			},
			EXECUTORS,
			now,
		),
		"Codex · Finishing · < 1 min",
	);
});

test("runnerAttentionRows shows one line per runner with a problem or prolonged inactivity", () => {
	const now = Date.parse("2026-11-28T14:00:00.000Z");
	const rows = runnerAttentionRows(
		{
			runners: [
				{
					index: 0,
					executor: "opencode",
					organization: "org_tedix",
					enabled: true,
					running: true,
					key: "runner-problem",
					problem: "No Work admitted for 3 passes\nwith errors",
					lastAdmissionAt: now - 2 * 60 * 60_000,
				},
				{
					index: 1,
					executor: "codex",
					organization: "org_tedix",
					enabled: true,
					running: true,
					key: "runner-idle",
					lastAdmissionAt: now - RUNNER_INACTIVE_AFTER_MS - 15 * 60_000,
				},
				{
					index: 2,
					executor: "claude-code",
					organization: "org_tedix",
					enabled: true,
					running: true,
					key: "runner-busy",
					lastAdmissionAt: now - 3 * 60 * 60_000,
				},
				{
					index: 3,
					executor: "devin",
					organization: "org_tedix",
					enabled: true,
					running: true,
					key: "runner-recent",
					lastAdmissionAt: now - 10 * 60_000,
				},
				{
					index: 4,
					executor: "cursor",
					organization: "org_tedix",
					enabled: false,
					running: false,
					key: "runner-disabled",
					problem: "Disabled runner should not appear",
				},
			],
			activeTasks: [
				{
					itemId: "11111111-1111-4111-8111-111111111111",
					executor: "claude-code",
					runnerKey: "runner-busy",
					phase: "running",
					startedAt: now - 5 * 60_000,
				},
			],
		},
		false,
		EXECUTORS,
		now,
	);

	assert.deepEqual(
		rows.map((row) => ({ title: row.title, sub: row.sub, tone: row.tone })),
		[
			{
				title: "OpenCode",
				sub: "No Work admitted for 3 passes with errors",
				tone: "warn",
			},
			{
				title: "Codex",
				sub: "No task picked up in 1h",
				tone: "warn",
			},
		],
	);

	// Prolonged inactivity falls back to startedAt when a runner never admitted a task,
	// and is hidden while tasks are paused.
	const neverAdmitted = {
		runners: [
			{
				index: 0,
				executor: "codex",
				organization: "org_tedix",
				enabled: true,
				running: true,
				key: "runner-new",
				startedAt: now - 50 * 60_000,
			},
		],
		activeTasks: [],
	};
	assert.equal(
		runnerAttentionRows(neverAdmitted, false, EXECUTORS, now)[0]?.sub,
		"No task picked up in 50 min",
	);
	assert.deepEqual(
		runnerAttentionRows(neverAdmitted, true, EXECUTORS, now),
		[],
	);
});

test("summarizeRunnerProblem collapses whitespace and bounds very long messages", () => {
	const long = `Error: ${"x".repeat(200)}`;
	const summarized = summarizeRunnerProblem(long);
	assert.equal(summarized.length, 140);
	assert.equal(summarized.endsWith("…"), true);
});
