import { afterEach, expect, it, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { contextCostMonitor } from "../../run-context-cost";
import {
	liveContextSamples,
	managedRequestSamples,
	managedTurnSamples,
} from "../../managed-request-samples";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, AGENT_STALL_WARNING_MS } from "../../agent-runtime";
import { runSessionTurn, type LaneSessionDelivery } from "../../lane-session";
import t3Adapter, { t3AgentIdentity } from "./t3-adapter";
import { answerDeadline } from "../../answer-deadline";
import { T3Connection } from "./t3-connection";
import { T3Unavailable } from "./t3-connection-types";
import {
	minimumT3Version,
	isCompatibleT3Version,
	isT3StatementFailure,
	t3CliFailure,
	t3Endpoint,
	connection,
} from "./t3-endpoint";
import { t3Quota } from "./t3-quota";
import {
	extractT3RunTelemetry,
	t3TurnResult,
	watchT3Turn,
} from "./t3-run-result";
import { stopRetainedT3Turn, T3_INTERRUPT_STALE_MS } from "./t3-retained-turn";
import { configSchema, type T3ThreadState } from "./t3-schemas";
import { createT3ReadHealth, t3ReadHealth } from "./t3-silence";
import { normalizeT3ThreadId } from "./t3-threads";

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0)) {
		rmSync(dir, { recursive: true, force: true });
	}
});

function threadState(
	thread: Partial<T3ThreadState["thread"]> = {},
	messages: T3ThreadState["messages"] = [],
): T3ThreadState {
	return {
		thread: {
			threadId: "thread-1",
			status: "completed",
			latestRunId: "run-1",
			activeRunId: null,
			providerInstanceId: "opencode",
			model: "amazon-bedrock/test",
			worktreePath: "/example/checkout",
			pendingRequestCount: 0,
			...thread,
		},
		messages,
		error: null,
	};
}

it("uses only an isolated managed session with exactly matching request counters", () => {
	const root = mkdtempSync(join(tmpdir(), "runner-counters-"));
	dirs.push(root);
	const env = { TEDIX_CONFIG_DIR: root, XDG_DATA_HOME: root };
	const cwd = join(root, "dispatchers", "runner", "runs", "work-2", "repo");
	const session = "ses_0123456789abABCDEFGHIJKLMN";
	mkdirSync(join(root, "opencode"));
	const db = new Database(join(root, "opencode", "opencode.db"));
	try {
		db.exec(`CREATE TABLE session_v2(id TEXT PRIMARY KEY,directory TEXT,parent_id TEXT,fork_session_id TEXT);
			CREATE TABLE session_message(session_id TEXT,seq INTEGER,type TEXT,data TEXT);`);
		db.run("INSERT INTO session_v2 VALUES(?,?,NULL,NULL)", [session, cwd]);
		db.run("INSERT INTO session_message VALUES(?,1,'user',NULL)", [session]);
		const warnings: string[] = [];
		const monitor = contextCostMonitor(undefined, (m) => warnings.push(m));
		const tick = () =>
			monitor(liveContextSamples("work", cwd, session, "azure/test", env));
		for (const seq of [2, 3]) {
			db.run("INSERT INTO session_message VALUES(?,?,'assistant',?)", [
				session,
				seq,
				JSON.stringify({
					model: { providerID: "azure", id: "test" },
					tokens: {
						input: 1,
						cache: { read: 119999, write: 40000 },
						output: 40,
						reasoning: 3,
					},
				}),
			]);
			tick();
			tick();
			expect(
				warnings.filter((m) => m.includes("Repeated cache writes")),
			).toHaveLength(seq - 2);
		}
		const state = threadState({ model: "azure/test" });
		state.attempts = [
			{ id: "attempt", runId: "run-1", nativeThreadId: session },
		];
		state.providerTurns = [
			{
				id: "turn",
				runAttemptId: "attempt",
				turnTokenUsage: {
					inputTokens: 320000,
					cachedInputTokens: 239998,
					cacheCreationTokens: 80000,
					outputTokens: 86,
					reasoningTokens: 6,
				},
			},
		];
		const result = extractT3RunTelemetry(state, "run-1");
		const total = result.usageSamples![0]!;
		const read = () =>
			managedRequestSamples(
				"work",
				cwd,
				result.nativeUsageSession!,
				total,
				env,
			);
		expect(managedTurnSamples("work", undefined, result, env)).toEqual([total]);
		expect(managedTurnSamples("work", cwd, result, env)).toMatchObject([
			{ input: 160000, output: 43, granularity: "request" },
			{ input: 160000, output: 43, granularity: "request" },
		]);
		expect(
			managedRequestSamples("another", cwd, session, total, env),
		).toBeUndefined();
		expect(
			managedRequestSamples("work", cwd, session, { ...total, cached: 0 }, env),
		).toBeUndefined();
		db.run("UPDATE session_v2 SET directory = ?", [root]);
		expect(read()).toBeUndefined();
		expect(
			managedRequestSamples("work", root, session, total, env),
		).toBeUndefined();
		db.run("UPDATE session_v2 SET directory = ?", [cwd]);
		db.run("INSERT INTO session_message VALUES(?,4,'user',NULL)", [session]);
		expect(read()).toBeUndefined();
	} finally {
		db.close();
	}
});

it("keeps T3 turn totals separate from request-level token counts", () => {
	const state = threadState();
	state.providerTurns = [
		{
			id: "a",
			runAttemptId: "run-1",
			turnTokenUsage: {
				inputTokens: 400000,
				cachedInputTokens: 320000,
				cacheCreationTokens: 4000,
			},
			tokenUsage: { inputTokens: 20000 },
		},
		{ id: "b", runAttemptId: "run-1", tokenUsage: { inputTokens: 1000 } },
	];
	expect(extractT3RunTelemetry(state, "run-1")).toMatchObject({
		usage: { input: 401000, cached: 320000 },
		usageSamples: [
			{ granularity: "aggregate", input: 400000, cacheWrite: 4000 },
			{ granularity: "aggregate", input: 1000 },
		],
	});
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
	const state = threadState({ status: "running", activeRunId: "run-1" }, [
		{ role: "user", runId: "run-1", text: "Work marker" },
	]);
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

it("reports a later T3 run without interrupting it", async () => {
	const run = (ordinal: number) => `run:thread:thread-1:ordinal:${ordinal}`;
	// A background task finished and T3 continued the thread by itself.
	const state = threadState({
		status: "running",
		latestRunId: run(2),
		activeRunId: run(2),
	});
	const interruptions: string[][] = [];
	const deps = {
		read: async () => state,
		interrupt: async (...args: string[]) => {
			interruptions.push(args);
		},
	};
	const turn = { marker: "Work marker", runId: run(1) };
	const superseded = {
		status: "superseded" as const,
		runId: run(1),
		laterRunId: run(2),
	};
	expect(await stopRetainedT3Turn("thread-1", turn, deps)).toEqual(superseded);
	// Between turns the thread still waits on its background task.
	state.thread.activeRunId = null;
	state.thread.status = "waiting";
	expect(await stopRetainedT3Turn("thread-1", turn, deps)).toEqual(superseded);
	state.thread.status = "completed";
	expect(await stopRetainedT3Turn("thread-1", turn, deps)).toEqual({
		status: "stopped",
	});
	expect(interruptions).toEqual([]);
});

it("only accepts a terminal response from the run sent by the admitted Attempt", () => {
	const state = threadState({ latestRunId: "run-2" }, [
		{ role: "assistant", runId: "run-1", text: "Earlier reply" },
		{ role: "assistant", runId: "run-2", text: "Current reply" },
	]);
	state.error = "Failed to execute statement";
	expect(() => t3TurnResult(state, "run-1")).toThrow("different latest run");
	expect(t3TurnResult(state, "run-2")).toEqual({
		exit: 0,
		message: "Current reply",
	});

	state.messages.pop();
	expect(t3TurnResult(state, "run-2")).toEqual({
		exit: 0,
		message: "T3 run completed without a final assistant message",
	});
});

it("reports a retryable store failure without exposing the provider's SQL", () => {
	const state = threadState({ status: "failed" });
	state.error = "Failed to execute statement";
	state.turnItems = [
		{
			id: "error",
			runId: "run-1",
			type: "error",
			failure: {
				message: "Failed to execute statement; SQL: SELECT private_value",
				code: "SQLITE_BUSY_RECOVERY",
			},
		},
	];
	const result = t3TurnResult(state, "run-1");
	expect(result).toMatchObject({
		exit: 1,
		failure: { kind: "session_store_unavailable", retryable: true },
	});
	expect(result?.failure?.message).toContain("database was busy");
	expect(JSON.stringify(result)).not.toContain("private_value");
});

it("waits when T3 acknowledged the send before recording the run", () => {
	const state = threadState({
		status: "running",
		latestRunId: "run:thread:thread-1:ordinal:2",
	});
	expect(t3TurnResult(state, "run:thread:thread-1:ordinal:3")).toBeUndefined();
});

it("waits for background work and settles from the continuation or saved declaration", () => {
	const sent = "run:thread:thread-1:ordinal:3";
	const later = "run:thread:thread-1:ordinal:4";
	const pushing = threadState(
		{
			latestRunId: sent,
			pendingBackgroundTasks: [{ taskId: "push" }],
		},
		[{ role: "assistant", runId: sent, text: "The push is still queued." }],
	);
	expect(t3TurnResult(pushing, sent)).toBeUndefined();
	expect(t3TurnResult(pushing, sent, false)).toMatchObject({ exit: 0 });

	const continued = threadState(
		{ latestRunId: later, status: "running", activeRunId: later },
		[
			...pushing.messages,
			{ role: "assistant", runId: later, text: "Push landed." },
		],
	);
	expect(t3TurnResult(continued, sent)).toBeUndefined();
	continued.thread.status = "completed";
	continued.thread.activeRunId = null;
	expect(t3TurnResult(continued, sent)).toEqual({
		exit: 0,
		message: "Push landed.",
	});
	const declared = "Done.\nTEDIX_LANE_RESULT {}";
	continued.messages[0] = { role: "assistant", runId: sent, text: declared };
	expect(t3TurnResult(continued, sent)).toEqual({ exit: 0, message: declared });

	continued.attempts = [{ id: "attempt-3", runId: sent, status: "failed" }];
	expect(t3TurnResult(continued, sent)).toMatchObject({ exit: 1 });
});

it("recovers a later declaration after the watched T3 run was cancelled", () => {
	const sent = "run:thread:thread-1:ordinal:1";
	const later = "run:thread:thread-1:ordinal:2";
	const declared = `TEDIX_LANE_RESULT ${JSON.stringify({
		workItemId: "11111111-2222-4333-8444-555555555555",
		workVersion: 1,
		contractVersion: 1,
		outcomeText: "Deliver the runner fix",
		outcome: "landed_unverified",
		commitSha: "a".repeat(40),
		unverified: "Release pending",
	})}`;
	const state = threadState({ latestRunId: sent, status: "cancelled" }, [
		{ role: "assistant", runId: sent, text: declared },
	]);
	state.attempts = [{ id: "attempt-1", runId: sent, status: "cancelled" }];
	expect(t3TurnResult(state, sent)).toMatchObject({ exit: 1 });

	state.thread.latestRunId = later;
	state.thread.status = "completed";
	state.messages.push({
		role: "assistant",
		runId: later,
		text: "Done.\nTEDIX_LANE_RESULT {",
	});
	expect(t3TurnResult(state, sent)).toMatchObject({ exit: 1 });

	state.messages.push({ role: "assistant", runId: later, text: declared });
	state.thread.status = "running";
	state.thread.activeRunId = later;
	expect(t3TurnResult(state, sent)).toBeUndefined();

	state.thread.status = "completed";
	state.thread.activeRunId = null;
	expect(t3TurnResult(state, sent)).toEqual({ exit: 0, message: declared });
});

it("settles the saved answer after a short drain and keeps launching beside a stuck run", async () => {
	const message = `Done.\nTEDIX_LANE_RESULT ${JSON.stringify({
		workItemId: "11111111-2222-4333-8444-555555555555",
		workVersion: 1,
		contractVersion: 1,
		outcomeText: "Deliver the runner fix",
		outcome: "landed_unverified",
		commitSha: "a".repeat(40),
		unverified: "Release pending",
	})}`;
	const background = [
		{ taskId: "stuck-shell", kind: "command", awaited: true },
	];
	const shell = {
		providerInstanceId: "opencode",
		modelSelection: { model: "azure/test" },
		worktreePath: null,
		pendingRuntimeRequest: null,
	};
	const stopped: unknown[] = [];
	let now = Date.now();
	const spies = [
		spyOn(Date, "now").mockImplementation(() => now),
		spyOn(connection, "hold").mockReturnValue(() => {}),
		spyOn(connection, "connect").mockRejectedValue(new Error("mocked")),
		spyOn(connection, "thread").mockImplementation((id) =>
			id === "thread-1"
				? {
						...shell,
						id,
						status: "waiting",
						latestRunId: "run-1",
						activeRunId: null,
						pendingBackgroundTasks: background,
					}
				: {
						...shell,
						id,
						status: "running",
						latestRunId: "run-2",
						activeRunId: "run-2",
					},
		),
		spyOn(connection, "request").mockImplementation(async (tag, payload) => {
			if (tag === "orchestration.forceStopThread") {
				stopped.push(payload);
				return { outcome: "killed", sharedWithThreadIds: [] };
			}
			return (payload as { threadId: string }).threadId === "thread-1"
				? {
						runs: [{ id: "run-1", status: "completed" }],
						messages: [{ role: "assistant", runId: "run-1", text: message }],
					}
				: { runs: [{ id: "run-2", status: "running" }], messages: [] };
		}),
	];
	const quiet = new AbortController();
	const quietRead = Promise.withResolvers<void>();
	const quietRun = watchT3Turn(
		"thread-2",
		"run-2",
		() => quietRead.resolve(),
		quiet.signal,
	);
	const quietEnd = quietRun.catch(() => {});
	const runtime = new AgentRuntime({
		...t3Adapter,
		openSession: () => t3Adapter.attachSession!("thread-1"),
	});
	let session: Awaited<ReturnType<typeof runtime.openSession>> | undefined;
	try {
		await quietRead.promise;
		session = await runtime.openSession({ cwd: "/test", settings: {} });
		const readAnswer = Promise.withResolvers<void>();
		const result = runSessionTurn(
			{ runtime, session },
			"brief",
			{ pending: { marker: "marker", turnId: "run-1" } },
			{ onAgentEvent: () => readAnswer.resolve() },
		);
		void result.catch(readAnswer.reject);
		await readAnswer.promise;
		expect(stopped).toHaveLength(0);
		now += 2 * AGENT_STALL_WARNING_MS;
		const unavailable = async () => {
			throw new T3Unavailable("no reply");
		};
		await t3ReadHealth.confirmBeforeLaunch(unavailable);
		expect(await result).toMatchObject({ exit: 0, message });
		expect(stopped).toEqual([{ threadId: "thread-1", runId: "run-1" }]);
		await t3ReadHealth.confirmBeforeLaunch(unavailable);
	} finally {
		await session?.close();
		quiet.abort();
		await quietEnd;
		for (const spy of spies) spy.mockRestore();
	}
}, 20_000);

it("defers new T3 tasks when the host read fails, then allows them after a successful read", async () => {
	const health = createT3ReadHealth();
	health.unavailable();
	const noReply = new T3Unavailable("T3 read timed out");
	await expect(
		health.confirmBeforeLaunch(async () => {
			throw noReply;
		}),
	).rejects.toBe(noReply);
	await health.confirmBeforeLaunch(async () => {});
	await health.confirmBeforeLaunch(async () => {
		throw noReply;
	});
});

it("requires a supported T3 version", () => {
	expect(isCompatibleT3Version("t3 v0.1.13")).toBe(true);
	expect(isCompatibleT3Version("1.0.0")).toBe(true);
	expect(isCompatibleT3Version("t3 v0.1.12")).toBe(false);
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
		const state = threadState(
			{ status: "failed", latestRunId: runId, providerInstanceId },
			[
				{
					role: "assistant",
					runId: "run:thread:thread-1:ordinal:1",
					text: declaration,
				},
				{ role: "user", runId, text: declaration },
				{ role: "assistant", runId, text: "Partial progress" },
			],
		);
		state.error = error;
		expect(t3TurnResult(state, runId)).toMatchObject({
			exit: 1,
			failure: { kind, retryable: true },
		});
		state.messages.splice(2, 0, {
			role: "assistant",
			runId,
			text: declaration,
		});
		expect(t3TurnResult(state, runId)).toEqual({
			exit: 0,
			message: declaration,
		});
	},
);

it("only recovers a failed run's saved declaration after a terminal disconnect", () => {
	const state = threadState({ status: "failed", activeRunId: "run-1" }, [
		{ role: "assistant", runId: "run-1", text: "TEDIX_LANE_RESULT {}" },
	]);
	state.error = "Error: Codex app-server closed";
	expect(t3TurnResult(state, "run-1")).toBeUndefined();

	state.thread.activeRunId = null;
	state.error = "Provider rejected this model";
	expect(t3TurnResult(state, "run-1")).toEqual({
		exit: 1,
		message: "Provider rejected this model",
	});
});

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
});

it("reads provider status when T3 supplies a null account email", () => {
	const { providers } = configSchema.parse({
		environment: { environmentId: "test", capabilities: {} },
		providers: [
			{
				instanceId: "codex",
				installed: true,
				enabled: true,
				status: "ready",
				auth: { status: "unauthenticated", email: null },
			},
		],
	});

	expect(providers[0]?.auth?.status).toBe("unauthenticated");
	expect(t3AgentIdentity(providers[0]!)).toEqual({});
});

it("normalizes T3 session keys for thread lookups", () => {
	expect(normalizeT3ThreadId("t3:thread-1")).toBe("thread-1");
	expect(normalizeT3ThreadId("codex:session-1")).toBe("codex:session-1");
});

it("treats T3's store failure as retryable and keeps the logged cause", () => {
	const error = t3CliFailure(
		["thread", "send"],
		"[12:00:01] error SqlError: database or disk is full\nInternal error: Failed to execute statement\n",
	);
	expect(error).toBeInstanceOf(T3Unavailable);
	expect(isT3StatementFailure(error)).toBe(true);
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
		await Promise.all([t3Endpoint(), t3Endpoint()]);
		expect(readFileSync(join(root, "calls"), "utf8")).toBe("x\n");
	} finally {
		if (saved[0] === undefined) delete process.env.T3CODE_HOME;
		else process.env.T3CODE_HOME = saved[0];
		if (saved[1] === undefined) delete process.env.T3CODE_CLI_PATH;
		else process.env.T3CODE_CLI_PATH = saved[1];
	}
});

it("keeps a finished run open until a read has its token counts", async () => {
	const dir = mkdtempSync(join(tmpdir(), "t3-usage-"));
	dirs.push(dir);
	// The CLI fallback answers with the run's result but no telemetry.
	const state = threadState({}, [
		{ role: "assistant", runId: "run-1", text: "Done" },
	]);
	const cli = join(dir, "t3");
	writeFileSync(cli, `#!/bin/sh\necho '${JSON.stringify(state)}'\n`, {
		mode: 0o700,
	});
	const previous = process.env.T3CODE_CLI_PATH;
	process.env.T3CODE_CLI_PATH = cli;
	let projections = 0;
	const spies = [
		spyOn(connection, "hold").mockReturnValue(() => {}),
		spyOn(connection, "connect").mockRejectedValue(new Error("offline")),
		spyOn(connection, "thread").mockReturnValue({
			id: "thread-1",
			status: "completed",
			latestRunId: "run-1",
			activeRunId: null,
			providerInstanceId: "claudeAgent",
			modelSelection: { model: "test" },
			worktreePath: null,
			pendingRuntimeRequest: null,
		} as unknown as ReturnType<typeof connection.thread>),
		spyOn(connection, "request").mockImplementation(async () => {
			if (++projections === 1) throw new T3Unavailable("busy");
			return {
				messages: state.messages,
				providerTurns: [
					{
						id: "turn-1",
						runAttemptId: "run-1",
						status: "completed",
						turnTokenUsage: { inputTokens: 100, outputTokens: 30 },
					},
				],
			};
		}),
	];
	try {
		const read: T3ThreadState[] = [];
		const result = await watchT3Turn(
			"thread-1",
			"run-1",
			(next) => read.push(next),
			new AbortController().signal,
		);
		expect(result).toEqual({ exit: 0, message: "Done" });
		expect(extractT3RunTelemetry(read.at(-1)!, "run-1").usage).toMatchObject({
			input: 100,
			output: 30,
		});
	} finally {
		for (const spy of spies) spy.mockRestore();
		if (previous === undefined) delete process.env.T3CODE_CLI_PATH;
		else process.env.T3CODE_CLI_PATH = previous;
	}
}, 20_000);

it.each([
	{ name: "sends a brief again when its thread never received it", sends: 2 },
	{ name: "does not repeat a brief its thread already shows", sends: 1 },
])(
	"$name",
	async ({ sends }) => {
		const root = realpathSync(mkdtempSync(join(tmpdir(), "t3-resend-")));
		dirs.push(root);
		mkdirSync(join(root, "userdata"));
		writeFileSync(
			join(root, "userdata", "server-runtime.json"),
			JSON.stringify({
				origin: "http://127.0.0.1:3773",
				serverVersion: minimumT3Version,
			}),
		);
		const cli = join(root, "t3");
		const received = join(root, "received");
		// The first send times out and T3 keeps nothing of it.
		writeFileSync(
			cli,
			`#!/bin/sh
[ "$1" = --version ] && echo ${minimumT3Version} && exit
echo x >> "${root}/sends"
if [ "$(wc -l < "${root}/sends")" -eq 1 ]; then
	cat > /dev/null
	echo "request timed out" >&2
	exit 1
fi
cat > "${received}"
echo '{"runId":"run-1"}'
`,
			{ mode: 0o755 },
		);
		const saved = [process.env.T3CODE_HOME, process.env.T3CODE_CLI_PATH];
		process.env.T3CODE_HOME = root;
		process.env.T3CODE_CLI_PATH = cli;
		const spies = [
			spyOn(connection, "hold").mockReturnValue(() => {}),
			spyOn(connection, "connect").mockRejectedValue(new Error("offline")),
			spyOn(connection, "thread").mockImplementation(
				() =>
					({
						id: "thread-1",
						status: existsSync(received) ? "completed" : "idle",
						latestRunId: existsSync(received) ? "run-1" : null,
						activeRunId: null,
						providerInstanceId: "claudeAgent",
						modelSelection: { model: "test" },
						worktreePath: root,
						pendingRuntimeRequest: null,
					}) as unknown as ReturnType<typeof connection.thread>,
			),
			spyOn(connection, "request").mockImplementation(async () =>
				existsSync(received)
					? {
							messages: [
								{
									role: "user",
									runId: "run-1",
									text: readFileSync(received, "utf8"),
								},
								{ role: "assistant", runId: "run-1", text: "Done" },
							],
							providerTurns: [
								{
									id: "turn-1",
									runAttemptId: "run-1",
									status: "completed",
									turnTokenUsage: { inputTokens: 1, outputTokens: 1 },
								},
							],
						}
					: { messages: [] },
			),
		];
		const checkpoints: NonNullable<LaneSessionDelivery["pending"]>[] = [];
		const run = async (delivery: LaneSessionDelivery = {}) => {
			const runtime = new AgentRuntime(t3Adapter);
			const settings = {};
			const model = "claudeAgent/test";
			const session = await runtime.openSession({
				cwd: root,
				model,
				settings,
				resume: {
					version: 1,
					sessionId: "thread-1",
					cwd: root,
					model,
					settings,
				},
			});
			return runSessionTurn(
				{ runtime, session },
				"The full brief",
				{ ...delivery, checkpoint: (pending) => checkpoints.push(pending) },
				{ lateDeliveryMs: 0 },
			);
		};
		try {
			const usage = (marker: string) =>
				t3Adapter.readRetainedUsage!("thread-1", [{ marker }], {
					workItemId: "work-1",
					cwd: root,
				});
			if (sends === 2) {
				// Only a thread that never ran counts as zero, not an unread turn.
				expect(await usage("unsent")).toEqual([]);
				await expect(run()).rejects.toThrow("timed out");
				const pending = checkpoints.at(-1)!;
				// Without its own brief at hand, a resumed run must not send another text.
				await expect(run({ pending })).rejects.toThrow("not sent again");
				expect(await run({ pending, resendAbsent: true })).toMatchObject({
					exit: 0,
					message: "Done",
				});
			} else {
				// The thread shows the brief, but the runner stopped before saving that.
				const pending = { marker: "[Tedix turn saved]" };
				writeFileSync(join(root, "sends"), "x\n");
				writeFileSync(received, `The full brief\n\n${pending.marker}`);
				expect(await run({ pending, resendAbsent: true })).toMatchObject({
					exit: 0,
					message: "Done",
				});
			}
			expect(readFileSync(join(root, "sends"), "utf8")).toBe(
				"x\n".repeat(sends),
			);
			expect(new Set(checkpoints.map(({ marker }) => marker)).size).toBe(1);
			expect(checkpoints.at(-1)).toMatchObject({ turnId: "run-1" });
			expect(await usage("another turn")).toBeUndefined();
			expect(readFileSync(received, "utf8")).toBe(
				`The full brief\n\n${checkpoints.at(-1)!.marker}`,
			);
		} finally {
			for (const spy of spies) spy.mockRestore();
			for (const [index, name] of [
				"T3CODE_HOME",
				"T3CODE_CLI_PATH",
			].entries()) {
				if (saved[index] === undefined) delete process.env[name];
				else process.env[name] = saved[index];
			}
		}
	},
	20_000,
);
