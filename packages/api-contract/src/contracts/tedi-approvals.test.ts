import { describe, expect, it } from "vite-plus/test";
import { ProvisionalOutcomeSchema } from "./tedi-approvals";

describe("provisional outcome contract", () => {
	it("rejects attempts to smuggle approval or executor state", () => {
		const result = ProvisionalOutcomeSchema.safeParse({
			id: "019d0000-0000-7000-8000-000000000001",
			tediId: "019d0000-0000-7000-8000-000000000002",
			orgId: "019d0000-0000-7000-8000-000000000003",
			conversationId: null,
			runId: null,
			kind: "configuration_proposal",
			state: "provisional",
			title: "Draft config",
			payload: {},
			createdAt: "2026-09-03T00:00:00.000Z",
			promotionApprovalRequestId: null,
			promotedAt: null,
			promotedBy: null,
			rolledBackAt: null,
			rolledBackBy: null,
			rollbackReason: null,
			status: "approved",
			workflowId: "executor-1",
		});
		expect(result.success).toBe(false);
	});
});
