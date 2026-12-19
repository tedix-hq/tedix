import { describe, expect, it } from "vite-plus/test";
import { buildCompletionEvidence } from "../utils/completion-evidence";

describe("execution evidence", () => {
	it("does not turn job acceptance into a completion claim", () => {
		const evidence = buildCompletionEvidence({
			operation: "exec",
			result: {
				accepted: true,
				executionId: "job-1",
				status: "running",
				checkpoint: { commitOid: "checkpoint-1" },
			},
			retryKey: "job-1",
		});
		expect(evidence.status).toBe("pending");
		expect(evidence.instruction).toContain("only after a terminal receipt");
		expect(evidence.instruction).toContain("yield for an automatic wake");
		expect(evidence.instruction).toContain(
			"otherwise use its documented status check",
		);
		expect(evidence.instruction).not.toContain("Read read_execution");
		expect(evidence.supportedClaims).toEqual(["the durable job was accepted"]);
		expect(evidence.unsupportedClaims).toContain("the job completed");
		expect(evidence.evidenceRefs).toEqual(["job-1", "checkpoint-1"]);
	});

	it("fails unknown explicit terminal statuses closed", () => {
		const evidence = buildCompletionEvidence({
			operation: "cms_preview",
			result: { status: "timeout", running: false, exitCode: null },
			retryKey: "cms-preview",
		});
		expect(evidence.status).toBe("failed");
		expect(evidence.supportedClaims).toEqual([]);

		const unknown = buildCompletionEvidence({
			operation: "provider_operation",
			result: { status: "waiting_for_vendor" },
			retryKey: "provider-operation",
		});
		expect(unknown.status).toBe("partial");
	});
});
