import { afterEach, expect, it, spyOn } from "bun:test";
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codeModeLiteral } from "@tedix/api-contract/utils/code-mode-literal";
import { runLaneProcess } from "../../lane-run";
import { AgentRuntime } from "../../agent-runtime";
import type { AgentSessionSnapshot } from "../../agent-adapter";
import { loadThreadHost } from "../../thread-host";
import {
	extractT3RunTelemetry,
	isCompatibleT3Version,
	t3Headroom,
	t3Quota,
	t3TurnResult,
	type T3ThreadState,
} from "./thread-host-adapter";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("only accepts a terminal response from the run sent by the admitted Attempt", () => {
	const state: T3ThreadState = {
		thread: {
			threadId: "thread-1",
			status: "completed",
			latestRunId: "run-2",
			activeRunId: null,
			providerInstanceId: "example",
			model: "test-model",
			worktreePath: "/example/checkout",
			pendingRequestCount: 0,
		},
		error: null,
		messages: [
			{ role: "assistant", runId: "run-1", text: "Earlier reply" },
			{ role: "assistant", runId: "run-2", text: "Current reply" },
		],
	};
	expect(() => t3TurnResult(state, "run-1")).toThrow("different latest run");
	expect(t3TurnResult(state, "run-2")).toEqual({
		exit: 0,
		message: "Current reply",
	});
	expect(
		t3TurnResult({ ...state, messages: state.messages.slice(0, 1) }, "run-2"),
	).toMatchObject({ exit: 0 });
	// T3 answers the send before its thread lists the new run: keep waiting.
	const sent = "run:thread:thread-1:ordinal:3";
	for (const latestRunId of [null, "run:thread:thread-1:ordinal:2"])
		expect(
			t3TurnResult(
				{
					...state,
					thread: { ...state.thread, status: "running", latestRunId },
				},
				sent,
			),
		).toBeUndefined();
	// A later run means another turn took the thread.
	expect(() =>
		t3TurnResult(
			{
				...state,
				thread: {
					...state.thread,
					latestRunId: "run:thread:thread-1:ordinal:4",
				},
			},
			sent,
		),
	).toThrow("different latest run");
	expect(isCompatibleT3Version("t3 v0.1.13")).toBe(true);
	expect(isCompatibleT3Version("0.1.13")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.14")).toBe(true);
	expect(isCompatibleT3Version("0.2.0")).toBe(true);
	expect(isCompatibleT3Version("1.0.0")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.12")).toBe(false);
	expect(isCompatibleT3Version("0.0.9")).toBe(false);
	expect(isCompatibleT3Version("unknown")).toBe(false);
});

it("uses exhausted model-specific quota only for the matching model before reset", () => {
	const now = Date.parse("2026-01-01T12:00:00Z");
	const reset = now + 60_000;
	const provider = {
		instanceId: "example",
		installed: true,
		enabled: true,
		status: "ready",
		usageLimits: {
			checkedAt: new Date(now).toISOString(),
			windows: [
				{ usedPercent: 30 },
				{
					usedPercent: 100,
					modelIds: ["frontier"],
					resetsAt: new Date(reset).toISOString(),
				},
			],
		},
	};
	expect(t3Quota(provider, "")?.windows).toHaveLength(1);
	expect(t3Quota(provider)?.windows).toEqual([
		expect.objectContaining({ name: "Usage", usedPercent: 30 }),
		expect.objectContaining({ name: "Usage · frontier", usedPercent: 100 }),
	]);
	expect(t3Headroom(provider, "frontier", now, 300_000)).toBe(0);
	expect(t3Headroom(provider, "light", now, 300_000)).toBe(70);
	expect(t3Headroom(provider, "frontier", reset, 300_000)).toBe(70);
	expect(
		t3Headroom(provider, "frontier", now + 300_001, 300_000),
	).toBeUndefined();
});

it("watches a percent-encoded run ID through slow and busy reads to lane settlement", async () => {
	const dir = mkdtempSync(join(tmpdir(), "thread-host-lane-test-"));
	dirs.push(dir);
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Fix a fictional widget");
	const script = join(dir, "host.js");
	const checkpoint = join(dir, "watched");
	const args = [
		"run",
		"--executor",
		"thread-host",
		"--project",
		"00000000-0000-4000-8000-000000000001",
		"--work-item",
		"00000000-0000-4000-8000-000000000002",
		"--brief",
		brief,
		"--model",
		"example/test-model",
	];
	const runtimeDir = join(dir, "userdata");
	mkdirSync(runtimeDir);
	writeFileSync(
		join(runtimeDir, "server-runtime.json"),
		JSON.stringify({
			origin: "http://127.0.0.1:1234",
			serverVersion: "0.1.13",
		}),
	);
	const threadId = "mcp:00000000-0000-4000-8000-000000000001";
	const runId = `run:thread:${encodeURIComponent(threadId)}:ordinal:1`;
	writeFileSync(
		script,
		`#!${process.execPath}
const { existsSync, writeFileSync } = require("node:fs");
const [command, action] = process.argv.slice(2);
const threadId = ${codeModeLiteral(threadId)};
const runId = ${codeModeLiteral(runId)};
const checkpoint = ${codeModeLiteral(checkpoint)};
const slow = ${codeModeLiteral(`${checkpoint}-slow`)};
const busy = ${codeModeLiteral(`${checkpoint}-busy`)};
if (command === "--version") console.log("t3 v0.1.13");
else if (action === "send") console.log(JSON.stringify({ runId }));
else if (action === "show" && process.argv.includes("0")) {
	console.log(JSON.stringify({
		thread: {
			threadId, latestRunId: null, activeRunId: null, status: "idle",
			providerInstanceId: "example", model: "test-model", worktreePath: ${codeModeLiteral(dir)}, pendingRequestCount: 0,
		}, messages: [], error: null,
	}));
}
else if (action === "show") {
// The first read dies like a timed-out one; a slow T3 must not end the run.
if (!existsSync(slow)) { writeFileSync(slow, ""); process.kill(process.pid, "SIGKILL"); }
// The next read fails like one that hit T3's busy database; it must retry too.
if (!existsSync(busy)) { writeFileSync(busy, ""); console.error("[ERROR] SqliteError: database is locked"); process.exit(1); }
const completed = existsSync(checkpoint);
writeFileSync(checkpoint, "");
console.log(JSON.stringify({
	thread: {
		threadId, latestRunId: runId, activeRunId: completed ? null : runId,
		status: completed ? "completed" : "running", providerInstanceId: "example",
		model: "test-model", worktreePath: ${codeModeLiteral(dir)}, pendingRequestCount: 0,
	},
	messages: completed ? [{ role: "assistant", runId, text: "Proof complete" }] : [],
	error: null,
}));
} else process.exit(1);
`,
	);
	chmodSync(script, 0o700);
	const previousCli = process.env.T3CODE_CLI_PATH;
	const previousHome = process.env.T3CODE_HOME;
	process.env.T3CODE_CLI_PATH = script;
	process.env.T3CODE_HOME = dir;
	const report = spyOn({ send: async (_receipt: unknown) => ({}) }, "send");
	try {
		const runtime = new AgentRuntime(await loadThreadHost());
		const resume: AgentSessionSnapshot = {
			version: 1,
			sessionId: threadId,
			cwd: dir,
			model: "example/test-model",
			settings: {},
		};
		expect(
			await runLaneProcess(args, {
				admitted: true,
				sessionKey: threadId,
				managedSession: {
					open: async () => ({
						runtime,
						session: await runtime.openSession({ ...resume, resume }),
					}),
				},
				report,
			}),
		).toBe(0);
		expect(report.mock.calls.at(-1)?.[0]).toMatchObject({
			sessionKey: threadId,
			state: "done",
			telemetry: { outcome: "succeeded", finalMessage: "Proof complete" },
		});
	} finally {
		if (previousCli === undefined) delete process.env.T3CODE_CLI_PATH;
		else process.env.T3CODE_CLI_PATH = previousCli;
		if (previousHome === undefined) delete process.env.T3CODE_HOME;
		else process.env.T3CODE_HOME = previousHome;
	}
}, 40_000);

it("extracts per-turn token usage, samples and tools for the active run while ignoring other runs and Claude otherUsage", () => {
	const runId = "run:thread:thread-1:ordinal:2";
	const state: T3ThreadState = {
		thread: {
			threadId: "thread-1",
			status: "completed",
			latestRunId: runId,
			activeRunId: null,
			providerInstanceId: "claudeAgent",
			model: "claude-opus-5-5",
			worktreePath: null,
			pendingRequestCount: 0,
		},
		messages: [{ role: "assistant", runId, text: "Done" }],
		attempts: [
			{ id: "attempt-old", runId: "run:thread:thread-1:ordinal:1" },
			{ id: "attempt-cur", runId },
		],
		providerTurns: [
			{
				id: "turn-old",
				runAttemptId: "attempt-old",
				status: "completed",
				turnTokenUsage: {
					inputTokens: 999_999,
					outputTokens: 88_888,
				},
			},
			{
				id: "turn-cur",
				runAttemptId: "attempt-cur",
				status: "completed",
				model: "claude-opus-5-5",
				turnTokenUsage: {
					inputTokens: 2_520_659,
					cachedInputTokens: 2_502_796,
					cacheCreationTokens: 17_843,
					outputTokens: 3_709,
					reasoningTokens: 793,
					// Cumulative SDK otherUsage is excluded by schema/extractor.
					...({
						otherUsage: { inputTokens: 154_123_135, outputTokens: 592_880 },
					} as object),
				},
			},
		],
		turnItems: [
			{
				id: "item-other-run",
				runId: "run:thread:thread-1:ordinal:1",
				type: "command_execution",
			},
			{ id: "item-1", runId, type: "command_execution" },
			{ id: "item-1", runId, type: "command_execution" },
			{ id: "item-2", runId, type: "file_change" },
			{
				id: "item-3",
				runId,
				type: "dynamic_tool",
				toolName: "mcp__tedix__code",
			},
		],
		error: null,
	};

	const extracted = extractT3RunTelemetry(state, runId);
	expect(extracted).toEqual({
		usage: {
			input: 2_520_659,
			cached: 2_502_796,
			output: 3_709,
			reasoning: 793,
		},
		usageSamples: [
			{
				model: "claude-opus-5-5",
				input: 2_520_659,
				cached: 2_502_796,
				cacheWrite: 17_843,
				output: 3_709,
				reasoning: 793,
			},
		],
		tools: {
			command_execution: 1,
			file_change: 1,
			mcp__tedix__code: 1,
		},
		turns: 1,
	});
});

it("recovers a long-title thread-host receipt without resending and applies the same telemetry and cost limit", async () => {
	const dir = mkdtempSync(join(tmpdir(), "thread-host-cost-test-"));
	dirs.push(dir);
	const brief = join(dir, "brief.txt");
	writeFileSync(brief, "Run bounded thread-host turn");
	const script = join(dir, "host.js");
	const runtimeDir = join(dir, "userdata");
	mkdirSync(runtimeDir);
	writeFileSync(
		join(runtimeDir, "server-runtime.json"),
		JSON.stringify({
			origin: "http://127.0.0.1:1234",
			serverVersion: "0.1.13",
		}),
	);
	const sends = join(dir, "send.log");
	const threadId = "thread-cost-1";
	const runId = "run:thread:thread-cost-1:ordinal:1";
	writeFileSync(
		script,
		`#!${process.execPath}
const [command, action] = process.argv.slice(2);
const threadId = ${codeModeLiteral(threadId)};
const runId = ${codeModeLiteral(runId)};
if (command === "--version") console.log("t3 v0.1.13");
else if (action === "send") {
	const prompt = require("node:fs").readFileSync(0, "utf8");
	require("node:fs").appendFileSync(${codeModeLiteral(sends)}, prompt);
	console.log(JSON.stringify({ runId }));
}
else if (action === "show") {
	const idle = process.argv.includes("0");
	console.log(JSON.stringify({
		thread: {
			threadId, latestRunId: idle ? null : runId, activeRunId: null,
			status: idle ? "idle" : "completed", providerInstanceId: "example",
			model: "test-model", worktreePath: ${codeModeLiteral(dir)}, pendingRequestCount: 0,
		},
		messages: idle ? [] : [
			{ role: "user", runId, text: require("node:fs").readFileSync(${codeModeLiteral(sends)}, "utf8") },
			{ role: "assistant", runId, text: "Finished turn" },
		],
		attempts: idle ? [] : [{ id: "att-1", runId }],
		providerTurns: idle ? [] : [{
			id: "pt-1", runAttemptId: "att-1", status: "completed", model: "test-model",
			turnTokenUsage: { inputTokens: 200, cachedInputTokens: 50, outputTokens: 20, reasoningTokens: 5 }
		}],
		turnItems: idle ? [] : [{ id: "ti-1", runId, type: "command_execution" }],
		error: null,
	}));
} else process.exit(1);
`,
	);
	chmodSync(script, 0o700);
	const previousCli = process.env.T3CODE_CLI_PATH;
	const previousHome = process.env.T3CODE_HOME;
	process.env.T3CODE_CLI_PATH = script;
	process.env.T3CODE_HOME = dir;
	const args = [
		"run",
		"--executor",
		"thread-host",
		"--project",
		"00000000-0000-4000-8000-000000000001",
		"--brief",
		brief,
		"--model",
		"example/test-model",
		"--work-item",
		"00000000-0000-4000-8000-000000000002",
	];
	const title = `Keep thread-host Work running ${"with a very long title ".repeat(6)}`;
	const limitState = {
		startedAt: Date.now(),
		turns: 0,
		tokens: 0,
		reason: undefined as string | undefined,
	};
	const reports: unknown[] = [];
	try {
		let receipt: AgentSessionSnapshot["pending"];
		const run = (pending?: AgentSessionSnapshot["pending"]) =>
			runLaneProcess(args, {
				admitted: true,
				sessionKey: threadId,
				label: title,
				limits: { maxCostUsd: 0.001, usdPerMillionTokens: 10 },
				limitState,
				onLimitState: (next) => Object.assign(limitState, next),
				managedSession: {
					pending,
					open: async () => {
						const runtime = new AgentRuntime(await loadThreadHost());
						const resume: AgentSessionSnapshot = {
							version: 1,
							sessionId: threadId,
							cwd: dir,
							model: "example/test-model",
							settings: {},
						};
						return {
							runtime,
							session: await runtime.openSession({ ...resume, resume }),
						};
					},
					checkpoint: (turn) => {
						receipt = turn;
					},
				},
				report: async (observation) => {
					reports.push(observation);
					return {};
				},
			});
		expect(await run()).toBe(1);
		expect(receipt?.turnId).toBe(runId);
		const originalPrompt = readFileSync(sends, "utf8");
		// The runner may have stopped before it could record the send acknowledgement.
		Object.assign(limitState, { turns: 0, tokens: 0, reason: undefined });
		expect(await run({ marker: receipt!.marker })).toBe(1);
		expect(receipt?.turnId).toBe(runId);
		expect(readFileSync(sends, "utf8")).toBe(originalPrompt);
		expect(limitState.tokens).toBe(220);
		expect(limitState.reason).toContain("Attempt estimated cost limit reached");
		expect(title.length).toBeGreaterThan(120);
		expect(reports.map((r) => (r as { state: string }).state)).toEqual([
			"working",
			"error",
			"working",
			"error",
		]);
		expect(reports.at(-1)).toMatchObject({
			label: title.trim().slice(0, 120),
			state: "error",
			telemetry: {
				outcome: "failed",
				tools: { command_execution: 1 },
				usage: { input: 200, cached: 50, output: 20, reasoning: 5 },
			},
		});
	} finally {
		if (previousCli === undefined) delete process.env.T3CODE_CLI_PATH;
		else process.env.T3CODE_CLI_PATH = previousCli;
		if (previousHome === undefined) delete process.env.T3CODE_HOME;
		else process.env.T3CODE_HOME = previousHome;
	}
}, 20_000);
