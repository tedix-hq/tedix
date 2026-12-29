import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { memoryStorage, tediDo } from "../test/tedi-do";
import type { ChatTurnStepRunner } from "./chat-turn-steps";
import { providerErrorWorkflowResult } from "./provider-error-settlement";
import {
	CHOSEN_MODEL_GONE_MESSAGE,
	isTerminalFailureWorkflowResult,
	runtimeErrorWorkflowResult,
} from "./runtime-error-settlement";

const configurationAndMigrationFences = [
	CHOSEN_MODEL_GONE_MESSAGE,
	"Default model is not configured in the trusted model catalog",
	"Pending Pi submission lost its original run configuration",
];

for (const message of [
	...configurationAndMigrationFences,
	"cron_tool_failure",
	"Model turn failed: Inference admission service temporarily unavailable: Database temporarily unavailable; retry shortly",
	"Durable provider-call ceiling reached",
	"Interrupted tool effects require reconciliation before recovery",
	"Conflicting inference receipt",
	"Paid inference requires private native origin capture",
	"Delegation preflight failed: work.add_work_item_comment is unauthorized; missing scopes: mcp:work.write",
	"capability tool unavailable: web_search; return to Home for rerouting",
	"capability gap: web.search; return to Home for rerouting",
	"Chat inference denied for stopped run: persisted-run",
	"Chat inference denied for canceled or stopped run: persisted-run",
]) {
	assert.equal(
		runtimeErrorWorkflowResult(new Error(message))?.stopReason,
		"runtime_error",
		message,
	);
}

for (const message of [
	"STALE_ATTEMPT: Attempt attempt-1 is no longer authoritative",
	"RPC workItems/heartbeatAttempt failed (409)",
	"wrapped delegated_work_authority_lost: run=run-1",
	"delegated_work_authority_lost:",
	"empty_assistant_message",
	"Durable Object storage reset",
	"Durable Object reset because its code was updated",
	"429 no_capacity",
	"Error code: 503 service unavailable",
	...configurationAndMigrationFences.flatMap((message) => [
		`wrapped ${message}`,
		`${message}; retry shortly`,
	]),
]) {
	assert.equal(runtimeErrorWorkflowResult(new Error(message)), null, message);
}

assert.equal(
	isTerminalFailureWorkflowResult(
		providerErrorWorkflowResult(new Error("Incorrect API key provided")),
	),
	true,
);
const providerPrefix = "Incorrect API key provided: ".padEnd(511, "x");
assert.equal(
	providerErrorWorkflowResult(new Error(`${providerPrefix}😀`))?.error,
	providerPrefix,
);
const exactFit = `${providerPrefix.slice(0, -1)}😀`;
assert.equal(
	providerErrorWorkflowResult(new Error(`${exactFit}x`))?.error,
	exactFit,
);
for (const output of [
	{ text: "partial", stopReason: "step_ceiling" },
	{ stopReason: "runtime_error", error: "x" },
]) {
	assert.equal(isTerminalFailureWorkflowResult(output), false);
}

const workflowId = "wf-1";
const payload = {
	runId: "run-1",
	sessionKey: "session-1",
	conversationId: "conversation-1",
	userText: "task",
	userTs: 0,
	clientRequestId: "request-1",
};

function settlementProbe(readStatus?: () => Promise<unknown>) {
	const storage = memoryStorage({
		[`wfctx:${workflowId}`]: payload,
		[`fanoutslot:${payload.runId}`]: workflowId,
	});
	const liveWorkItemSlots = new Map([[payload.runId, workflowId]]);
	const notices: string[] = [];
	const failures: string[] = [];
	const agent = tediDo({
		ctx: { storage },
		liveWorkItemSlots,
		getWorkflowStatus: readStatus,
		async cleanupChatWorkflowImages() {},
		async mirrorFailedTurn({ runId }: { runId: string }) {
			failures.push(runId);
		},
		sessionHarness: {
			async appendTurn(_session: string, turn: { content: string }) {
				assert.ok(storage.data.has(`wfctx:${workflowId}`));
				notices.push(turn.content);
			},
		},
	});
	return {
		agent,
		failures,
		notices,
		assertReleased() {
			assert.equal(storage.data.has(`wfctx:${workflowId}`), false);
			assert.equal(storage.data.has(`fanoutslot:${payload.runId}`), false);
			assert.equal(liveWorkItemSlots.size, 0);
		},
	};
}

// A missed completion callback can be recovered from native status. The
// supplied assistant text must reach the session before dispatch is cleared.
{
	const text = "I could not finish: the provider refused.";
	const probe = settlementProbe(async () => ({
		status: "complete",
		output: { text, stopReason: "runtime_error", error: "provider refused" },
	}));
	assert.equal(
		await probe.agent.reconcileChatWorkflowTerminalInner({
			workflowInstanceId: workflowId,
			attempt: 0,
		}),
		true,
	);
	assert.deepEqual(probe.notices, [text]);
	probe.assertReleased();
}

// Bun runs the executable suite; keep its globals out of Worker source types.
const { mock } = createRequire(import.meta.url)("bun:test") as {
	mock: { module(name: string, factory: () => Record<string, unknown>): void };
};
class HarnessNonRetryableError extends Error {}
mock.module("cloudflare:workflows", () => ({
	NonRetryableError: HarnessNonRetryableError,
}));
mock.module("agents", () => ({
	getAgentByName: () => {
		throw new Error("unexpected named stub acquisition");
	},
}));
mock.module("agents/workflows", () => ({ AgentWorkflow: class {} }));
const { ChatTurnWorkflow } = await import("./chat-turn-workflow");

const lostAuthority =
	"delegated_work_authority_lost: run=run-1 attempt=attempt-1 work=work-1";
for (const { observe, message, terminal } of [
	{ observe: false, message: lostAuthority, terminal: true },
	{ observe: true, message: lostAuthority, terminal: true },
	{
		observe: false,
		message: "Requested model provider is temporarily unavailable",
		terminal: false,
	},
	{ observe: true, message: "fetch failed", terminal: false },
]) {
	const probe = settlementProbe();
	let facetCalls = 0;
	let observations = 0;
	let completions = 0;
	const instance = Object.create(ChatTurnWorkflow.prototype) as InstanceType<
		typeof ChatTurnWorkflow
	>;
	Object.defineProperty(instance, "agent", {
		value: {
			markChatWorkflowStarted: async () => true,
			runFacetWorkflowTurn: async () => {
				if (++facetCalls === 1) {
					if (!observe) throw new Error(message);
					return {
						text: "",
						stopReason: "computer_pending",
						pendingComputerExecutions: ["execution-1"],
					};
				}
				return { text: "done", stopReason: "stop", toolCalls: [] };
			},
			readFacetComputerExecutions: async () => {
				if (++observations === 1) throw new Error(message);
				return { ready: true, retryAfterSeconds: 30 };
			},
		},
	});
	const step: ChatTurnStepRunner = {
		async do(_name, config, callback) {
			try {
				return await callback({ attempt: 1 });
			} catch (error) {
				if (error instanceof HarnessNonRetryableError || !config.retries?.limit)
					throw error;
				return callback({ attempt: 2 });
			}
		},
		async sleep() {
			throw new Error("an immediately ready turn should not sleep");
		},
		async reportComplete(result) {
			completions++;
			await probe.agent.onWorkflowComplete(
				"CHAT_TURN_WORKFLOW",
				workflowId,
				result,
			);
		},
	};
	const run = instance.run(
		{ instanceId: workflowId, payload } as Parameters<typeof instance.run>[0],
		step as unknown as Parameters<typeof instance.run>[1],
	);

	if (terminal && observe) {
		await assert.rejects(run, {
			constructor: HarnessNonRetryableError,
			message,
		});
		assert.equal(
			facetCalls,
			1,
			"must not resume the model after authority loss",
		);
		assert.equal(completions, 0, "native error handling owns settlement");
	} else if (terminal) {
		assert.equal((await run).error, message);
		assert.equal(facetCalls, 1, "a terminal failure must not retry");
		assert.deepEqual(probe.failures, [payload.runId]);
		assert.equal(probe.notices.length, 1, "keep a visible fallback notice");
		probe.assertReleased();
	} else {
		assert.equal((await run).text, "done");
		if (observe) assert.equal(observations, 2);
		assert.equal(completions, 1);
		assert.deepEqual(probe.failures, []);
	}
}
