import { describe, expect, it } from "vite-plus/test";
import {
	hasSuccessfulCompletionEvidence,
	hasTerminalJobCompletionEvidence,
} from "./runtime-execution-evidence";

describe("runtime execution evidence", () => {
	it("does not promote a job acceptance or prose to terminal proof", () => {
		expect(
			hasTerminalJobCompletionEvidence({
				completionEvidence: {
					operation: "exec",
					status: "pending",
					supportedClaims: ["the durable job was accepted"],
				},
			}),
		).toBe(false);
		expect(
			hasTerminalJobCompletionEvidence("All tests passed with read_execution"),
		).toBe(false);
	});

	it("fails closed on malformed and unsuccessful serialized receipts", () => {
		expect(
			hasTerminalJobCompletionEvidence(
				JSON.stringify({
					completionEvidence: {
						operation: "read_execution",
						status: "failed",
						supportedClaims: [],
					},
				}),
			),
		).toBe(false);
		expect(hasSuccessfulCompletionEvidence("{not-json")).toBe(false);
	});
});
