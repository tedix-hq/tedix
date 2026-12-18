import { afterEach, expect, it } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { t3AgentIdentity } from "./t3-adapter";
import { answerDeadline } from "../../answer-deadline";
import { T3Connection, T3Unavailable } from "./t3-connection";
import {
	isCompatibleT3Version,
	isT3StatementFailure,
	t3CliFailure,
	t3Endpoint,
} from "./t3-endpoint";
import { t3Quota } from "./t3-quota";
import { t3TurnResult } from "./t3-run-result";
import { stopRetainedT3Turn, T3_INTERRUPT_STALE_MS } from "./t3-retained-turn";
import type { T3ThreadState } from "./t3-schemas";
import { normalizeT3ThreadId } from "./t3-threads";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

it("ignores malformed T3 quota reset times without losing valid reset times", () => {
	const resetsAt = "2026-12-19T00:00:00Z";
	const snapshot = t3Quota({
		instanceId: "opencode",
		installed: true,
		enabled: true,
		status: "ready",
		usageLimits: {
			checkedAt: "2026-12-18T00:00:00Z",
			windows: [
				{ usedPercent: 30, resetsAt: "bad" },
				{ usedPercent: 50, resetsAt },
			],
		},
	});

	expect(snapshot?.windows?.map((window) => window.resetAt)).toEqual([
		undefined,
		Date.parse(resetsAt),
	]);
	expect(snapshot?.resetAt).toBe(Date.parse(resetsAt));
});

it("does not count time the runner's own loop was blocked against T3", async () => {
	let expired = false;
	const cancel = answerDeadline(200, () => (expired = true), 50);
	// The runner reads its receipts synchronously for longer than the deadline.
	const busyUntil = Date.now() + 500;
	while (Date.now() < busyUntil);
	await new Promise((done) => setTimeout(done, 20));
	expect(expired).toBe(false);
	await new Promise((done) => setTimeout(done, 400));
	expect(expired).toBe(true);
	cancel();
});

it("abandons only the interrupted T3 run after a full window without progress", async () => {
	const state: T3ThreadState = {
		thread: {
			threadId: "thread-1",
			status: "running",
			latestRunId: "run-1",
			activeRunId: "run-1",
			providerInstanceId: "opencode",
			model: "amazon-bedrock/test",
			worktreePath: "/example/checkout",
			pendingRequestCount: 0,
		},
		messages: [{ role: "user", runId: "run-1", text: "Work marker" }],
		error: null,
	};
	const interruptions: string[][] = [];
	let now = 1000;
	let unreachable = false;
	const deps = {
		read: async () => {
			if (unreachable) throw new T3Unavailable("Read unavailable");
			return state;
		},
		interrupt: async (...args: string[]) => {
			interruptions.push(args);
		},
		now: () => now,
	};
	const turn = { marker: "Work marker" };
	const first = await stopRetainedT3Turn("thread-1", turn, deps);
	if (first.status !== "pending" || !first.check)
		throw new Error("Expected a recorded interrupt");
	now += T3_INTERRUPT_STALE_MS;
	state.messages.push({ role: "assistant", runId: "run-1", text: "Progress" });
	const progressed = await stopRetainedT3Turn(
		"thread-1",
		{ ...turn, stopCheck: first.check },
		deps,
	);
	if (progressed.status !== "pending" || !progressed.check)
		throw new Error("Progress should restart the clock");
	const retained = { ...turn, stopCheck: progressed.check };
	now += T3_INTERRUPT_STALE_MS - 1;
	expect(await stopRetainedT3Turn("thread-1", retained, deps)).toMatchObject({
		status: "pending",
	});
	now++;
	unreachable = true;
	expect(await stopRetainedT3Turn("thread-1", retained, deps)).toEqual({
		status: "pending",
	});
	unreachable = false;
	expect(await stopRetainedT3Turn("thread-1", retained, deps)).toEqual({
		status: "abandoned",
		runId: "run-1",
		provider: "opencode",
		model: "amazon-bedrock/test",
	});
	state.thread.activeRunId = state.thread.latestRunId = "run-2";
	expect(await stopRetainedT3Turn("thread-1", retained, deps)).toEqual({
		status: "pending",
	});
	state.thread.activeRunId = null;
	state.thread.status = "interrupted";
	expect(await stopRetainedT3Turn("thread-1", retained, deps)).toEqual({
		status: "stopped",
	});
	expect(interruptions).toEqual([["thread-1", "run-1"]]);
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
	// A stale error or assistant text cannot classify a completed run as failed.
	expect(
		t3TurnResult({ ...state, error: "Failed to execute statement" }, "run-2"),
	).toEqual({
		exit: 0,
		message: "Current reply",
	});

	const failed = {
		...state,
		thread: { ...state.thread, status: "failed" as const },
	};
	for (const [code, detail] of [
		[
			"unknown",
			"The database cause was not reported. Check the host and provider logs for this run.",
		],
		["SQLITE_BUSY_RECOVERY", "The SQLite database was busy."],
	] as const) {
		const message = `T3 provider turn reported: Failed to execute statement. ${detail}`;
		const observation = {
			...failed,
			error: "Failed to execute statement",
			turnItems: [
				{
					id: "error",
					runId: "run-2",
					type: "error",
					failure: {
						message: "Failed to execute statement; SQL: SELECT private_value",
						code,
					},
				},
			],
		};
		expect(t3TurnResult(observation, "run-2")).toEqual({
			exit: 1,
			message,
			failure: {
				kind: "session_store_unavailable",
				phase: "turn",
				retryable: true,
				message,
			},
		});
	}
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
	// Work eab1f28c (Dec 2026): the sent run ended while its push still ran
	// in the background, and the run settled as agent_gave_up.
	const pushing = {
		...state,
		thread: {
			...state.thread,
			latestRunId: sent,
			pendingBackgroundTasks: [{ taskId: "push" }],
		},
		messages: [
			{ role: "assistant", runId: sent, text: "The push is still queued." },
		],
	};
	expect(t3TurnResult(pushing, sent)).toBeUndefined();
	// Past the wait limit the run settles from what it said.
	expect(t3TurnResult(pushing, sent, false)).toMatchObject({ exit: 0 });
	// T3 continued the thread when the task ended: settle from that run, once
	// it stops, unless only the sent run declared a result.
	const continued = {
		...state,
		messages: [
			{ role: "assistant", runId: sent, text: "Sent run reply" },
			{
				role: "assistant",
				runId: "run:thread:thread-1:ordinal:4",
				text: "Push landed.",
			},
		],
	};
	const later = {
		...state.thread,
		latestRunId: "run:thread:thread-1:ordinal:4",
	};
	expect(
		t3TurnResult(
			{
				...continued,
				thread: {
					...later,
					status: "running",
					activeRunId: "run:thread:thread-1:ordinal:4",
				},
			},
			sent,
		),
	).toBeUndefined();
	expect(t3TurnResult({ ...continued, thread: later }, sent)).toEqual({
		exit: 0,
		message: "Push landed.",
	});
	const declared = "Done.\nTEDIX_LANE_RESULT {}";
	expect(
		t3TurnResult(
			{
				...continued,
				messages: [
					{ role: "assistant", runId: sent, text: declared },
					continued.messages[1]!,
				],
				thread: later,
			},
			sent,
		),
	).toEqual({ exit: 0, message: declared });
	expect(
		t3TurnResult(
			{
				...continued,
				attempts: [{ id: "attempt-3", runId: sent, status: "failed" }],
				thread: later,
			},
			sent,
		),
	).toMatchObject({ exit: 1 });
	expect(isCompatibleT3Version("t3 v0.1.13")).toBe(true);
	expect(isCompatibleT3Version("0.1.13")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.14")).toBe(true);
	expect(isCompatibleT3Version("0.2.0")).toBe(true);
	expect(isCompatibleT3Version("1.0.0")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.12")).toBe(false);
	expect(isCompatibleT3Version("0.0.9")).toBe(false);
	expect(isCompatibleT3Version("unknown")).toBe(false);
});

it.each([
	[
		"opencode",
		"OpenCode ended the turn with an error while T3 Code was reconnecting.",
		"transport_interrupted",
	],
	["codex", "Error: Codex app-server closed", "provider_process_exited"],
])(
	"recovers only the watched run's saved result after %s disconnects",
	(providerInstanceId, error, kind) => {
		const runId = "run:thread:thread-1:ordinal:2";
		const declaration = 'TEDIX_LANE_RESULT {"outcome":"completed"}';
		const state: T3ThreadState = {
			thread: {
				threadId: "thread-1",
				status: "failed",
				latestRunId: runId,
				activeRunId: null,
				providerInstanceId,
				model: "test-model",
				worktreePath: "/example/checkout",
				pendingRequestCount: 0,
			},
			error,
			messages: [
				{
					role: "assistant",
					runId: "run:thread:thread-1:ordinal:1",
					text: declaration,
				},
				{ role: "user", runId, text: declaration },
				{ role: "assistant", runId, text: "Partial progress" },
			],
		};
		expect(t3TurnResult(state, runId)).toMatchObject({
			exit: 1,
			failure: { kind, retryable: true, phase: "turn" },
		});
		expect(
			t3TurnResult(
				{ ...state, thread: { ...state.thread, activeRunId: runId } },
				runId,
			),
		).toBeUndefined();
		state.messages.splice(2, 0, {
			role: "assistant",
			runId,
			text: declaration,
		});
		expect(t3TurnResult(state, runId)).toEqual({
			exit: 0,
			message: declaration,
		});
		expect(
			t3TurnResult({ ...state, error: "Provider rejected this model" }, runId),
		).toEqual({ exit: 1, message: "Provider rejected this model" });
	},
);

it("reads an agent's version, account and version flag from T3's provider row", () => {
	const row = {
		instanceId: "codex",
		installed: true,
		enabled: true,
		status: "ready",
		version: "0.30.0",
		auth: { status: "authenticated", email: "dev@example.com" },
		compatibilityAdvisory: {
			status: "unsupported",
			recommendedVersion: "0.37.0",
		},
		versionAdvisory: { status: "behind_latest", latestVersion: "0.40.0" },
	};
	expect(t3AgentIdentity(row)).toEqual({
		version: "0.30.0",
		account: "dev@example.com",
		versionIssue: "unsupported",
		recommendedVersion: "0.37.0",
	});
	expect(
		t3AgentIdentity({ ...row, compatibilityAdvisory: undefined }),
	).toMatchObject({
		versionIssue: "update-available",
		recommendedVersion: "0.40.0",
	});
	expect(
		t3AgentIdentity({
			...row,
			version: null,
			auth: undefined,
			compatibilityAdvisory: undefined,
			versionAdvisory: undefined,
		}),
	).toEqual({});
});

it("normalizes T3 session keys for thread lookups", () => {
	for (const sessionKey of ["t3:thread-1", "thread-1"]) {
		expect(normalizeT3ThreadId(sessionKey)).toBe("thread-1");
	}
	expect(normalizeT3ThreadId("codex:session-1")).toBe("codex:session-1");
});

it("treats T3's store failure as retryable and keeps the logged cause", () => {
	const error = t3CliFailure(
		["thread", "send"],
		"[12:00:01] error SqlError: database or disk is full\nInternal error: Failed to execute statement\n",
	);
	expect(error).toBeInstanceOf(T3Unavailable);
	expect(isT3StatementFailure(error)).toBe(true);
	expect(error.message).toContain("Failed to execute statement");
	expect(error.message).toContain("disk was full");
	expect(
		t3CliFailure(["thread", "send"], "Thread not found"),
	).not.toBeInstanceOf(T3Unavailable);
});

it("reuses one T3 bearer across reconnects and drops it only when T3 rejects it", async () => {
	const accepted = new Set(["token-1", "token-2"]);
	const server = Bun.serve({
		port: 0,
		fetch(request, server) {
			const token = request.headers.get("authorization")?.slice(7) ?? "";
			if (!accepted.has(token)) return new Response(null, { status: 401 });
			return server.upgrade(request) ? undefined : new Response(null);
		},
		websocket: { message() {} },
	});
	const issued: string[] = [];
	const revoked: string[] = [];
	const connection = new T3Connection({
		endpoint: async () => new URL(`ws://127.0.0.1:${server.port}/ws`),
		issue: async () => {
			const token = `token-${issued.length + 1}`;
			issued.push(token);
			return { sessionId: token, token };
		},
		revoke: async (sessionId) => {
			revoked.push(sessionId);
		},
	});
	try {
		await connection.connect();
		// An idle close between runs keeps the bearer, so the next run spawns no T3 CLI.
		connection.close({ revoke: false });
		await connection.connect();
		expect(issued).toEqual(["token-1"]);
		expect(revoked).toEqual([]);
		connection.close({ revoke: false });
		accepted.delete("token-1");
		await expect(connection.connect()).rejects.toBeInstanceOf(T3Unavailable);
		await new Promise((done) => setTimeout(done, 1_100));
		await connection.connect();
		expect(issued).toEqual(["token-1", "token-2"]);
	} finally {
		connection.close();
		server.stop(true);
	}
	expect(revoked).toEqual(["token-2"]);
});

it("runs one T3 version check for preparations that start together", async () => {
	const root = mkdtempSync(join(tmpdir(), "t3-endpoint-"));
	dirs.push(root);
	mkdirSync(join(root, "userdata"));
	writeFileSync(
		join(root, "userdata", "server-runtime.json"),
		JSON.stringify({
			origin: "http://127.0.0.1:3773",
			serverVersion: "0.1.16",
		}),
	);
	const cli = join(root, "t3");
	writeFileSync(
		cli,
		`#!/bin/sh\necho x >> "${root}/calls"\nsleep 0.3\necho 0.1.16\n`,
		{ mode: 0o755 },
	);
	const saved = [process.env.T3CODE_HOME, process.env.T3CODE_CLI_PATH];
	process.env.T3CODE_HOME = root;
	process.env.T3CODE_CLI_PATH = cli;
	try {
		await Promise.all([t3Endpoint(), t3Endpoint(), t3Endpoint()]);
		expect(
			readFileSync(join(root, "calls"), "utf8").trim().split("\n"),
		).toEqual(["x"]);
	} finally {
		if (saved[0] === undefined) delete process.env.T3CODE_HOME;
		else process.env.T3CODE_HOME = saved[0];
		if (saved[1] === undefined) delete process.env.T3CODE_CLI_PATH;
		else process.env.T3CODE_CLI_PATH = saved[1];
	}
});
