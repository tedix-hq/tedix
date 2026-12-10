import { describe, expect, it } from "vite-plus/test";
import { applyWorkflowExecutionHeaders } from "./workflow-execution-headers";

const caller = {
	authType: "service" as const,
	skillRunId: "run-1",
	skillId: "skill-1",
	workflowStepId: "step-1",
	workflowStepName: "fetch offers",
	workflowStepCount: 2,
	workflowStepAttempt: 3,
	workflowCallId: "call-1",
	workflowIdempotencyKey: "idem-1",
};

describe("workflow execution header forwarding", () => {
	it("sends only the provider-facing key to third-party origins", () => {
		const headers: Record<string, string> = {};
		applyWorkflowExecutionHeaders(headers, caller, {
			includeTedixProvenance: false,
		});

		expect(headers).toEqual({
			"Idempotency-Key": "idem-1",
			"X-Idempotency-Key": "idem-1",
		});
	});
});
