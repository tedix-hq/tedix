import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { memoryStorage, tediDo } from "../test/tedi-do";
import { workflowDispatchDiagnostics } from "./durable-messages-send";

const dispatchFailure =
	(expected: ReturnType<typeof workflowDispatchDiagnostics>) =>
	(error: unknown) => {
		assert.deepEqual(workflowDispatchDiagnostics(error), expected);
		return true;
	};

const binding = "CHAT_TURN_WORKFLOW";
const params = { runId: "run", sessionKey: "chat:fixture" };
const options = { id: "workflow", agentBinding: "TEDI_AGENT" };
const journalKey = "runtime-admission-workflow:run";
const receiptKey = "runtime-admission-workflow-started:run";
const missing = async () => {
	throw new Error("instance.not_found");
};

function dispatchFixture(
	storage = memoryStorage(),
	fields: Record<string, unknown> = {},
) {
	const agent = tediDo({
		ctx: { storage },
		runtimeAdmission: () => null,
		env: { [binding]: { get: missing } },
		runWorkflow: async () => assert.fail("unexpected native workflow start"),
		...fields,
	});
	return {
		agent,
		dispatch: () =>
			agent.dispatchAdmittedChatWorkflow(binding, params, options),
	};
}

// Recovery checks admission only after reading an absent cancellation marker.
{
	const storage = memoryStorage({ "wfcancel:canceled-run": true });
	const checks: string[] = [];
	const agent = tediDo({
		ctx: { storage },
		async assertChatTurnActive(runId: string) {
			checks.push(runId);
		},
	});
	assert.equal(await agent.canRecoverChatTurn("canceled-run"), false);
	assert.equal(await agent.canRecoverChatTurn("run"), true);
	storage.get = async () => {
		throw new Error("storage unavailable");
	};
	await assert.rejects(agent.canRecoverChatTurn("run"), /storage unavailable/);
	assert.deepEqual(checks, ["run"]);
}

// Older journal rows recorded the start inline.
{
	const storage = memoryStorage({
		[journalKey]: { params, id: options.id, stage: "dispatched" },
	});
	await dispatchFixture(storage).dispatch();
}

for (const phase of ["before_journal", "before_start"] as const) {
	const storage = memoryStorage();
	const { dispatch } = dispatchFixture(storage, {
		runtimeAdmission: () => ({
			async assertAcceptedTurn() {
				if (phase === "before_journal" || storage.data.has(journalKey))
					throw new Error("admission denied");
			},
		}),
	});
	await assert.rejects(
		dispatch,
		dispatchFailure({ dispatchFailure: "admission_denied", phase }),
	);
	assert.equal(storage.data.has(journalKey), phase === "before_start");
}

// Native start requires a durable journal.
{
	const storage = memoryStorage();
	storage.put = async () => {
		throw new Error("storage unavailable");
	};
	const { dispatch } = dispatchFixture(storage);
	await assert.rejects(
		dispatch,
		dispatchFailure({
			dispatchFailure: "journal_write_failed",
			stage: "dispatching",
		}),
	);
}

// A native start that never reached the service can be retried under the same id.
{
	const storage = memoryStorage();
	const starts: unknown[][] = [];
	const { dispatch } = dispatchFixture(storage, {
		async runWorkflow(...args: unknown[]) {
			starts.push(args);
			if (starts.length === 1) throw new Error("dispatch unavailable");
		},
	});
	await assert.rejects(
		dispatch,
		dispatchFailure({
			dispatchFailure: "native_start_failed",
			receipt: "not_found",
		}),
	);
	await dispatch();
	assert.deepEqual(starts, [
		[binding, params, options],
		[binding, params, options],
	]);
	assert.equal(await storage.get(receiptKey), options.id);
}

// A lost confirmation is recovered from the native instance on redelivery.
{
	const storage = memoryStorage();
	const put = storage.put;
	let failReceipt = true;
	storage.put = async (key, value) => {
		if (key === receiptKey && failReceipt)
			throw new Error("receipt unavailable");
		await put(key, value);
	};
	let starts = 0;
	let lookups = 0;
	const { dispatch } = dispatchFixture(storage, {
		env: {
			[binding]: {
				get: async () => {
					lookups++;
					return { status: async () => ({ status: "running" }) };
				},
			},
		},
		runWorkflow: async () => {
			starts++;
		},
	});
	await dispatch();
	failReceipt = false;
	await dispatch();
	assert.equal(await storage.get(receiptKey), options.id);
	await dispatch();
	assert.equal(lookups, 1);
	assert.equal(starts, 1);
	assert.equal(
		storage.writes.filter((write) => write.key === journalKey).length,
		1,
	);
}

// The watchdog can recreate an instance that is missing despite a start receipt.
{
	const storage = memoryStorage({
		[journalKey]: { params, id: options.id, stage: "dispatching" },
		[receiptKey]: options.id,
		"wfctx:workflow": { ...params, restartCount: 0, admittedAt: 1 },
	});
	const starts: unknown[][] = [];
	const { agent } = dispatchFixture(storage, {
		getPlatformClient: async () => ({
			listRuntimeEvents: async () => ({ events: [] }),
		}),
		getWorkflowStatus: missing,
		assertChatTurnActive: async () => {},
		restartWorkflow: async () => assert.fail("restarted a missing instance"),
		runWorkflow: async (...args: unknown[]) => {
			starts.push(args);
		},
		schedule: async () => {},
	});
	await agent.reconcileChatWorkflowStart({
		workflowInstanceId: options.id,
		attempt: 0,
	});
	assert.deepEqual(starts, [[binding, params, options]]);
}

// An unmirrored local row has no canonical run/outcome evidence.
{
	const agent = tediDo({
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
