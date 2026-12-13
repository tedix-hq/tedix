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
		failure === "dispatch"
			? "uncertain"
			: failure === "admission-after"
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
// A native instance created despite a failed or unrecorded dispatch is the
// receipt: redelivery acknowledges it instead of failing as uncertain forever.
{
	const params = { runId: "run", sessionKey: "chat:fixture" };
	const storage = memoryStorage();
	let exists = false;
	let dispatches = 0;
	const agent = tediDo({
		ctx: { storage },
		runtimeAdmission: () => null,
		env: {
			CHAT_TURN_WORKFLOW: {
				get: async () => {
					if (!exists) throw new Error("instance.not_found");
					return { status: async () => ({ status: "running" }) };
				},
			},
		},
		runWorkflow: async () => {
			dispatches++;
			exists = true;
			throw new Error("network connection lost");
		},
	});
	const options = { id: "workflow", agentBinding: "TEDI_AGENT" } as const;
	await agent.dispatchAdmittedChatWorkflow(
		"CHAT_TURN_WORKFLOW",
		params,
		options,
	);
	const key = "runtime-admission-workflow:run";
	assert.equal(
		(await storage.get<{ stage: string }>(key))?.stage,
		"dispatched",
	);
	await storage.put(key, { params, id: "workflow", stage: "uncertain" });
	await agent.dispatchAdmittedChatWorkflow(
		"CHAT_TURN_WORKFLOW",
		params,
		options,
	);
	assert.equal(
		(await storage.get<{ stage: string }>(key))?.stage,
		"dispatched",
	);
	assert.equal(dispatches, 1);
}
// The start watchdog starts a missing instance from its admitted journal;
// restarting an instance that was never created can only fail.
{
	const params = { runId: "run", sessionKey: "chat:fixture" };
	const storage = memoryStorage({
		"runtime-admission-workflow:run": {
			params,
			id: "workflow",
			stage: "dispatched",
		},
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
	assert.equal(
		(await storage.get<{ stage: string }>("runtime-admission-workflow:run"))
			?.stage,
		"dispatched",
	);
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
