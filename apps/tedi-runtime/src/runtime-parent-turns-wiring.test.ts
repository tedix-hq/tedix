import assert from "node:assert/strict";
import { memoryStorage, tediDo } from "../test/tedi-do";
import { workflowDispatchDiagnostics } from "./durable-messages-send";

const dispatchFailure =
	(expected: ReturnType<typeof workflowDispatchDiagnostics>) =>
	(error: unknown) => {
		assert.deepEqual(workflowDispatchDiagnostics(error), expected);
		return true;
	};

// Cancellation/storage failures stop recovery before the turn is re-checked.
{
	let activeChecks = 0;
	const agent = tediDo({
		ctx: { storage: { get: async () => true } },
		async assertChatTurnActive() {
			activeChecks++;
		},
	});
	assert.equal(await agent.canRecoverChatTurn("canceled-run"), false);
	assert.equal(activeChecks, 0);
	agent.ctx.storage.get = async () => {
		throw new Error("storage unavailable");
	};
	await assert.rejects(agent.canRecoverChatTurn("run"), /storage unavailable/);
	assert.equal(activeChecks, 0);
	agent.ctx.storage.get = async () => undefined;
	assert.equal(await agent.canRecoverChatTurn("run"), true);
	assert.equal(activeChecks, 1);
}

// A recorded dispatch is acknowledged without repeating the workflow effect.
{
	const params = { runId: "run", sessionKey: "chat:example" };
	const agent = tediDo({
		runtimeAdmission: () => ({ assertAcceptedTurn: async () => {} }),
		ctx: {
			storage: memoryStorage({
				"runtime-admission-workflow:run": {
					params,
					id: "workflow",
					stage: "dispatched",
				},
			}),
		},
		runWorkflow: async () => assert.fail("repeated a dispatched workflow"),
	});
	await agent.dispatchAdmittedChatWorkflow("CHAT_TURN_WORKFLOW", params, {
		id: "workflow",
		agentBinding: "TEDI_AGENT",
	});
	await assert.rejects(
		agent.dispatchAdmittedChatWorkflow(
			"CHAT_TURN_WORKFLOW",
			{ ...params, sessionKey: "changed" },
			{ id: "workflow", agentBinding: "TEDI_AGENT" },
		),
		dispatchFailure({
			dispatchFailure: "original_dispatch_changed",
			changedFields: ["sessionKey"],
		}),
	);
}

// Failed admission or journal persistence cannot reach native dispatch.
for (const failure of [
	"admission-before",
	"admission-after",
	"storage",
	"dispatch",
] as const) {
	let checks = 0;
	let dispatches = 0;
	const storage = memoryStorage();
	const params = { runId: "run", sessionKey: "chat:fixture" };
	if (failure === "storage")
		storage.put = async () => {
			throw new Error("storage");
		};
	const agent = tediDo({
		ctx: { storage },
		env: {
			CHAT_TURN_WORKFLOW: {
				get: async () => {
					throw new Error("instance.not_found");
				},
			},
		},
		runtimeAdmission: () =>
			failure === "storage" || failure === "dispatch"
				? null
				: {
						assertAcceptedTurn: async () => {
							checks++;
							if (checks === (failure === "admission-before" ? 1 : 2))
								throw new Error(failure);
						},
					},
		runWorkflow: async () => {
			dispatches++;
			throw new Error("dispatch");
		},
	});
	await assert.rejects(
		agent.dispatchAdmittedChatWorkflow("CHAT_TURN_WORKFLOW", params, {
			id: "workflow",
			agentBinding: "TEDI_AGENT",
		}),
		failure === "storage"
			? dispatchFailure({
					dispatchFailure: "journal_write_failed",
					stage: "dispatching",
				})
			: dispatchFailure(
					failure === "dispatch"
						? { dispatchFailure: "native_start_failed", receipt: "not_found" }
						: {
								dispatchFailure: "admission_denied",
								phase:
									failure === "admission-before"
										? "before_journal"
										: "before_start",
							},
				),
	);
	assert.equal(dispatches, failure === "dispatch" ? 1 : 0);
	const prior = await storage.get<{ stage: string }>(
		"runtime-admission-workflow:run",
	);
	assert.equal(
		prior?.stage,
		failure === "dispatch" || failure === "admission-after"
			? "dispatching"
			: undefined,
	);
	// A start the native service never received is retried on redelivery
	// under the same id instead of failing as uncertain forever.
	if (failure === "dispatch") {
		await assert.rejects(
			agent.dispatchAdmittedChatWorkflow("CHAT_TURN_WORKFLOW", params, {
				id: "workflow",
				agentBinding: "TEDI_AGENT",
			}),
			dispatchFailure({
				dispatchFailure: "native_start_failed",
				receipt: "not_found",
			}),
		);
		assert.equal(dispatches, 2);
	}
	// An interrupted start left "dispatching"; redelivery re-checks admission
	// and starts the run.
	if (failure === "admission-after") {
		await assert.rejects(
			agent.dispatchAdmittedChatWorkflow("CHAT_TURN_WORKFLOW", params, {
				id: "workflow",
				agentBinding: "TEDI_AGENT",
			}),
			dispatchFailure({
				dispatchFailure: "native_start_failed",
				receipt: "not_found",
			}),
		);
		assert.equal(checks, 4);
		assert.equal(dispatches, 1);
	}
}
// If the confirmation write fails, redelivery recovers the original input and
// confirms the existing instance without starting it again or rewriting input.
{
	const params = { runId: "run", sessionKey: "chat:fixture" };
	const key = "runtime-admission-workflow:run";
	const startedKey = "runtime-admission-workflow-started:run";
	const storage = memoryStorage();
	const put = storage.put;
	let failReceipt = true;
	storage.put = async (key, value) => {
		if (key === startedKey && failReceipt)
			throw new Error(
				"Internal error in Durable Object storage caused object to be reset; private detail",
			);
		await put(key, value);
	};
	let dispatches = 0;
	let lookups = 0;
	const agent = tediDo({
		ctx: { storage },
		runtimeAdmission: () => null,
		env: {
			CHAT_TURN_WORKFLOW: {
				get: async () => {
					lookups++;
					return { status: async () => ({ status: "running" }) };
				},
			},
		},
		runWorkflow: async () => {
			dispatches++;
		},
	});
	const options = { id: "workflow", agentBinding: "TEDI_AGENT" } as const;
	const warnings: unknown[][] = [];
	const warn = console.warn;
	try {
		console.warn = (...args: unknown[]) => warnings.push(args);
		await agent.dispatchAdmittedChatWorkflow(
			"CHAT_TURN_WORKFLOW",
			params,
			options,
		);
	} finally {
		console.warn = warn;
	}
	assert.deepEqual(warnings, [
		[
			"[isolate.do] workflow dispatch journal write failed",
			{
				component: "tedi-runtime",
				dispatchFailure: "journal_write_failed",
				stage: "dispatched",
				exception: { type: "Error" },
				messageClass: ["storage caused object to be reset"],
			},
		],
	]);
	assert.deepEqual(await storage.get(key), {
		params,
		id: "workflow",
		stage: "dispatching",
	});
	assert.equal(await storage.get(startedKey), undefined);
	failReceipt = false;
	await agent.dispatchAdmittedChatWorkflow(
		"CHAT_TURN_WORKFLOW",
		params,
		options,
	);
	assert.equal(await storage.get(startedKey), "workflow");
	await agent.dispatchAdmittedChatWorkflow(
		"CHAT_TURN_WORKFLOW",
		params,
		options,
	);
	assert.equal(lookups, 1);
	assert.equal(dispatches, 1);
	assert.equal(storage.writes.filter((write) => write.key === key).length, 1);
}
// The start watchdog starts a missing instance from its admitted journal;
// restarting an instance that was never created can only fail.
{
	const params = { runId: "run", sessionKey: "chat:fixture" };
	const storage = memoryStorage({
		"runtime-admission-workflow:run": {
			params,
			id: "workflow",
			stage: "dispatching",
		},
		"runtime-admission-workflow-started:run": "workflow",
		"wfctx:workflow": { ...params, restartCount: 0, admittedAt: 1 },
	});
	const missing = async () => {
		throw new Error("instance.not_found");
	};
	const started: unknown[] = [];
	const agent = tediDo({
		ctx: { storage },
		runtimeAdmission: () => null,
		env: { CHAT_TURN_WORKFLOW: { get: missing } },
		getPlatformClient: async () => ({
			listRuntimeEvents: async () => ({ events: [] }),
		}),
		getWorkflowStatus: missing,
		assertChatTurnActive: async () => {},
		restartWorkflow: async () => assert.fail("restarted a missing instance"),
		runWorkflow: async (_binding: string, input: unknown, options: unknown) => {
			started.push({ input, options });
		},
		schedule: async () => {},
	});
	await agent.reconcileChatWorkflowStart({
		workflowInstanceId: "workflow",
		attempt: 0,
	});
	assert.deepEqual(started, [
		{ input: params, options: { id: "workflow", agentBinding: "TEDI_AGENT" } },
	]);
}
// An unmirrored local row has no canonical run/outcome evidence.
{
	const agent = tediDo({
		env: {},
		state: { tediId: "fixture-tedi", slug: "fixture" },
		sessionRepo: {
			listTurns: () => [
				{
					role: "assistant",
					content: "opaque local text",
					sessionKey: "owned",
					ts: 1,
				},
			],
		},
	});
	const result = await agent.readMessagesForSession("owned");
	assert.equal(result.messages[0]?.content, "opaque local text");
	assert.equal("status" in result.messages[0], false);
	assert.equal("runId" in result.messages[0], false);
	assert.equal("error" in result.messages[0], false);
}
