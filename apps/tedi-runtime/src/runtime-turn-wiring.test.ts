import "../test/mocked-core-store";
import assert from "node:assert/strict";
import { tediDo } from "../test/tedi-do";

// Missing approval transport retains the original request and schedules bounded retries.
{
	const scheduled: unknown[][] = [];
	const agent = tediDo({
		env: {},
		schedule: async (...args: unknown[]) => scheduled.push(args),
	});
	const request = {
		approvalRequestId: "approval",
		executionId: "execution",
		sessionKey: "chat:example",
		codeHash: "hash",
		conversationId: "conversation",
	};
	assert.equal(await agent.proposeCodemodeExecuteApproval(request), null);
	await agent.scheduleCodemodeApprovalRepair({ ...request, repairAttempt: 4 });
	await agent.scheduleCodemodeApprovalRepair({ ...request, repairAttempt: 5 });
	assert.deepEqual(scheduled, [
		[
			30,
			"repairCodemodeExecuteApproval",
			{ ...request, repairAttempt: 1 },
			{ idempotent: true, retry: { maxAttempts: 3 } },
		],
		[
			480,
			"repairCodemodeExecuteApproval",
			{ ...request, repairAttempt: 5 },
			{ idempotent: true, retry: { maxAttempts: 3 } },
		],
	]);
}

// A failed repair cannot rewrite the durable correlation.
{
	let reads = 0;
	const agent = tediDo({
		proposeCodemodeExecuteApproval: async () => null,
		ctx: {
			storage: {
				get: async () => {
					reads++;
					assert.fail("must not read correlation");
				},
			},
		},
	});
	await agent.repairCodemodeExecuteApproval({ executionId: "execution" });
	assert.equal(reads, 0);
}
