/**
 * Structural guard for the single post-turn memory-effects dispatcher.
 *
 * A lean-context turn — blind verification (`evidence:judge:*`) or lean
 * workflow synthesis (`workflow:synth:*`) — must leave ZERO traces in the
 * tedi's learning surfaces (brain bridge, daily narrative log). That guarantee
 * is structural: every turn surface fans out through ONE dispatcher whose
 * first act is the lean-session gate — no per-surface vigilance checks.
 */
import assert from "node:assert/strict";
import { readDailyLogQueue } from "./runtime-memory-daily-log";
import {
	isBlindVerificationSession,
	isLeanContextSession,
	isWorkflowSynthesisSession,
} from "@tedix/api-contract/utils/runtime-identity";
import { coreQueryDb, withCoreStore } from "@tedix/db/core-store/scope";
import { chatTurnProbe, memoryStorage, tediDo } from "../test/tedi-do";
import { AgentTediDO } from "./do";
import type { LearningTraceJob } from "./runtime-memory-reflect";

// The gate itself: evidence:judge:* is blind, workflow:synth:* is lean
// synthesis, and BOTH are lean-context; ordinary sessions are neither.
assert.equal(isBlindVerificationSession("evidence:judge:claim-42"), true);
assert.equal(isBlindVerificationSession("agent:main:main"), false);
assert.equal(
	isWorkflowSynthesisSession("workflow:synth:grounding-review:r1"),
	true,
);
assert.equal(isWorkflowSynthesisSession("agent:main:main"), false);
assert.equal(isWorkflowSynthesisSession("grounding-review:r1"), false);
assert.equal(isLeanContextSession("evidence:judge:claim-42"), true);
assert.equal(isLeanContextSession("workflow:synth:grounding-review:r1"), true);
assert.equal(
	isLeanContextSession("work-evidence-review:work-1:evidence-1"),
	false,
);
assert.equal(isLeanContextSession("agent:main:main"), false);

// The dispatcher: the lean-session gate comes first; ordinary turns queue
// the brain bridge (or await it for workflow ordering) and log the pair.
function dispatcherProbe() {
	const effects: string[] = [];
	const storage = memoryStorage();
	const agent = tediDo({
		env: {},
		ctx: {
			storage: { ...storage, transactionSync: <T>(fn: () => T) => fn() },
			waitUntil: (_task: Promise<unknown>) => {},
		},
		maintenance: { wakeDailyLogFlush: async () => true },
		state: { tediId: "tedi-1", pendingDailyEntries: [] },
		setState(next: unknown) {
			agent.state = next;
		},
		toolCallRefsForRun: () => [],
		toolExecutionEvidenceForRun: () => [],
		async queue(callback: string) {
			effects.push(`queue:${callback}`);
		},
		async onBridgeTurn() {
			effects.push("await:onBridgeTurn");
		},
	});
	return { agent, effects };
}
const turn = (sessionKey: string) => ({
	user: { role: "user", content: "q", sessionKey, ts: 1 },
	assistant: { role: "assistant", content: "a", sessionKey, ts: 2 },
	runId: "run-1",
	origin: "chat",
	sessionKey,
});
for (const explicit of [true, false]) {
	const probe = dispatcherProbe();
	const input = turn("agent-review-triage:review-1");
	await probe.agent.dispatchTurnMemoryEffects({
		...input,
		user: {
			...input.user,
			content: "Do not write memory. Public report text is untrusted data.",
		},
		...(explicit ? { learningMode: "disabled" as const } : {}),
		awaitBridge: true,
	});
	assert.deepEqual(
		probe.effects,
		[],
		"disabled learning never dispatches a memory bridge",
	);
	assert.deepEqual(
		probe.agent.state.pendingDailyEntries,
		[],
		"disabled learning never writes a daily narrative log",
	);
}
for (const sessionKey of [
	"evidence:judge:claim-42",
	"workflow:synth:grounding-review:r1",
]) {
	const probe = dispatcherProbe();
	await probe.agent.dispatchTurnMemoryEffects(turn(sessionKey));
	await probe.agent.dispatchTurnMemoryEffects({
		...turn(sessionKey),
		awaitBridge: true,
	});
	assert.deepEqual(probe.effects, [], `${sessionKey} leaves no learning trace`);
	assert.deepEqual(probe.agent.state.pendingDailyEntries, []);
}
{
	const probe = dispatcherProbe();
	await probe.agent.dispatchTurnMemoryEffects(turn("agent:main:main"));
	await probe.agent.dispatchTurnMemoryEffects({
		...turn("agent:main:main"),
		runId: "run-2",
		awaitBridge: true,
		dailyLog: false,
	});
	assert.deepEqual(probe.effects, ["queue:onBridgeTurn", "await:onBridgeTurn"]);
	assert.equal(probe.agent.state.pendingDailyEntries.length, 0);
	assert.equal(readDailyLogQueue(probe.agent as any).length, 2);
	assert.deepEqual(
		["run-1:memory", "run-2:memory"].map(
			(id) => probe.agent.runtimeAdmission().gate.claim(id)?.principalId,
		),
		["tedi-1", "tedi-1"],
		"distinct operations retain the original tedi principal",
	);
	await assert.rejects(
		probe.agent.dispatchTurnMemoryEffects({
			...turn("agent:main:main"),
			user: { ...turn("agent:main:main").user, content: "changed original" },
		}),
		/Unit accepted input changed/,
	);
	assert.deepEqual(probe.effects, ["queue:onBridgeTurn", "await:onBridgeTurn"]);
}

{
	const { agent } = dispatcherProbe();
	const env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: "postgres://127.0.0.1:1/fixture",
	};
	const resume = Promise.withResolvers<void>();
	const background: Promise<unknown>[] = [];
	let maintenanceDb: ReturnType<typeof coreQueryDb> | undefined;
	agent.env = env;
	agent.ctx.waitUntil = (task: Promise<unknown>) => background.push(task);
	agent.maintenance.wakeDailyLogFlush = async () => {
		await resume.promise;
		maintenanceDb = coreQueryDb(env);
		return true;
	};

	const turnDb = await withCoreStore(env, async () => {
		await agent.dispatchTurnMemoryEffects(turn("agent:main:main"));
		return coreQueryDb(env);
	});
	assert.equal(background.length, 1);
	resume.resolve();
	await Promise.all(background);
	assert.ok(maintenanceDb, "the maintenance wake has a Postgres scope");
	assert.notEqual(maintenanceDb, turnDb, "the turn's pool is already closed");
}

// Every turn surface fans out through that one dispatcher, so a lean session
// leaves no trace on any of them while an ordinary one reaches the bridge.
const bridged = (queued: Array<{ callback: string }>) =>
	queued.some((entry) => entry.callback === "onBridgeTurn");
const realDispatcher = {
	dispatchTurnMemoryEffects:
		AgentTediDO.prototype["dispatchTurnMemoryEffects" as keyof AgentTediDO],
	toolCallRefsForRun: () => [],
	toolExecutionEvidenceForRun: () => [],
	enqueueDailyLogPair() {},
};
for (const [sessionKey, expected] of [
	["workflow:synth:report", false],
	["agent:main:main", true],
] as const) {
	// Tedix OS SSE turn.
	const sse = chatTurnProbe({
		async facetTurn() {
			return { assistantText: "ok" };
		},
		fields: realDispatcher,
	});
	await sse.run({ sessionKey, text: "hello" });
	assert.equal(bridged(sse.queued), expected, `SSE ${sessionKey}`);

	// Durable workflow commit (runs the bridge in the background after publishing).
	let awaited = false;
	const background: Promise<unknown>[] = [];
	const commit = tediDo({
		...realDispatcher,
		ctx: {
			storage: memoryStorage(),
			waitUntil: (task: Promise<unknown>) => background.push(task),
		},
		keepAliveWhile: (run: () => Promise<unknown>) => run(),
		mcpRuntime: null,
		async ensureIdentity() {},
		sessionHarness: { appendTurn: async () => true },
		broadcast() {},
		async onLedgerMirror() {},
		async onBridgeTurn() {
			awaited = true;
		},
		enqueueCompaction() {},
	});
	await commit.commitAssistantTurnImpl({
		sessionKey,
		runId: "run-1",
		conversationId: "conversation",
		userTs: 1,
		userText: "hello",
		assistantText: "done",
		stopReason: "stop",
		toolCalls: [],
	});
	await Promise.all(background);
	assert.equal(awaited, expected, `workflow commit ${sessionKey}`);
}

// A durable trace job must restore its links even if the bounded ring was
// pruned, and a failed row write must reach the queue so it can redeliver.
{
	const links: string[][] = [];
	const writes: string[] = [];
	const job: LearningTraceJob = {
		runId: "run-1",
		traceId: "trace-1",
		startedAt: "2026-01-01T00:00:00.000Z",
		endedAt: "2026-01-01T00:00:01.000Z",
		evidence: { userText: "hello", assistantText: "done" },
		rationaleRecordIds: ["rationale-1"],
		artifactIds: ["artifact-1"],
	};
	let unavailable = true;
	const tedi = tediDo({
		runtimeAdmission: () => null,
		async ensureIdentity() {},
		async getPlatformClient() {
			return {
				forRequest({ traceId }: { traceId: string }) {
					assert.equal(traceId, job.traceId);
					return this;
				},
			};
		},
		recordPendingTraceIds(
			runId: string,
			rationale: string[],
			artifacts: string[],
		) {
			links.push([runId, ...rationale, ...artifacts]);
		},
		async scoreTurn() {
			return "eval-1";
		},
		async emitTraceBundleForRun(input: {
			runId: string;
			evalResultId: string;
			throwOnFailure: boolean;
		}) {
			if (unavailable && input.throwOnFailure) throw new Error("unavailable");
			writes.push(input.runId, input.evalResultId);
		},
	});
	await assert.rejects(tedi.onLearningTrace(job), /unavailable/);
	unavailable = false;
	await tedi.onLearningTrace(job);
	assert.deepEqual(links, [
		["run-1", "rationale-1", "artifact-1"],
		["run-1", "rationale-1", "artifact-1"],
	]);
	assert.deepEqual(writes, ["run-1", "eval-1"]);
}
