import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { memoryStorage, tediDo } from "../test/tedi-do";
import {
	computerExecutionWakeKey,
	type ComputerExecutionWakeRecord,
} from "./computer-execution-wake";

// Detached reads must never borrow a later turn's authority.
{
	const platform = {};
	const active = { runId: "run-a", conversationId: "conversation-a", platform };
	const agent = tediDo({
		activeTurnBinding: active,
		getPlatformClient: async () => platform,
	});
	assert.equal(await agent.resolveWorkstationTurnBinding(null), null);
	assert.equal(await agent.resolveWorkstationTurnBinding(undefined), active);
	const replacement = { runId: "run-b", conversationId: "conversation-b" };
	assert.deepEqual(await agent.resolveWorkstationTurnBinding(replacement), {
		...replacement,
		platform,
	});
	agent.activeTurnBinding = { ...replacement, platform };
	assert.equal(
		await agent.resolveWorkstationTurnBinding(undefined),
		agent.activeTurnBinding,
	);
}

// Missing identity fails before acquisition or confirmation can produce effects.
{
	let confirmed = false;
	const agent = tediDo({ state: {}, ensureIdentity: async () => {} });
	assert.deepEqual(
		await agent.requestWorkstationTool({}, null, async () => {
			confirmed = true;
		}),
		{ ok: false, error: "Tedi identity is not resolved" },
	);
	assert.equal(confirmed, false);
}

// A collected wake is inert; no process read or dispatch is owed.
{
	const agent = tediDo({
		ctx: { storage: { get: async () => undefined } },
		readWorkstationJobTool: async () =>
			assert.fail("collected wake read a process"),
	});
	await agent.onComputerExecutionWake({ executionId: "collected" });
}

// Re-arming must leave a future wake after the running schedule is deleted.
{
	const record: ComputerExecutionWakeRecord = {
		attempt: 0,
		command: "echo done",
		detachedAt: Date.now(),
		environment: {
			cwd: "/home/tedi/workstation",
			leaseId: "lease-1",
			preparation: "repository",
			ready: true,
		},
		executionId: "running",
		sessionKey: "main",
	};
	const runningPayload = { executionId: record.executionId };
	const storage = memoryStorage({
		[computerExecutionWakeKey(record.executionId)]: record,
	});
	const futureWakes: unknown[] = [];
	const agent = tediDo({
		ctx: { storage },
		readWorkstationJobTool: async () => ({ running: true, terminal: false }),
		async schedule(
			_delay: number,
			callback: string,
			payload: unknown,
			options?: { idempotent?: boolean },
		) {
			assert.equal(callback, "onComputerExecutionWake");
			// The SDK reuses the running row when callback and payload match.
			if (
				options?.idempotent === false ||
				JSON.stringify(payload) !== JSON.stringify(runningPayload)
			)
				futureWakes.push(payload);
		},
	});
	await agent.onComputerExecutionWake(runningPayload);
	assert.equal(futureWakes.length, 1);
}

// Concurrent calls share the parent's provisioning lock even across fresh adapters.
{
	let active: unknown = null;
	let starts = 0;
	const agent = tediDo({
		inspectFiberByKey: async () => active,
		listFibers: async () => [],
		startFiber: async () => {
			starts++;
			await Promise.resolve();
			active = { fiberId: "fiber-one", status: "running", accepted: true };
			return active;
		},
	});
	const results = await Promise.all([
		agent.startWorkstationProvisioningFiber({ leaseId: "lease-one" }, null),
		agent.startWorkstationProvisioningFiber({ leaseId: "lease-one" }, null),
	]);
	assert.equal(starts, 1);
	assert.deepEqual(
		results.map((result) => result.accepted),
		[true, false],
	);
}
