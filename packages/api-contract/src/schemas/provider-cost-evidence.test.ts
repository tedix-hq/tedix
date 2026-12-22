import { describe, expect, it } from "vite-plus/test";
import {
	RecordProviderCostEvidenceInputSchema,
	reportedCostDecimalToMicros,
} from "./provider-cost-evidence";

describe("provider estimate facts", () => {
	it("preserves zero and rejects noncanonical or nonfinite costs", () => {
		expect(reportedCostDecimalToMicros("0")).toBe(0);
		for (const value of [" 1", "01", "NaN", "Infinity"])
			expect(() => reportedCostDecimalToMicros(value)).toThrow();
	});
	it("rejects claimed approval, append without an Attempt, and duplicate sources", () => {
		const input = {
			mode: "validate_only",
			financialWorkItemId: "00000000-0000-4000-8000-000000000001",
			approvalProposalId: "00000000-0000-4000-8000-000000000002",
			approvalDecisionId: "00000000-0000-4000-8000-000000000003",
			attemptId: null,
			records: [
				{
					sourceCallId: "source",
					expectedSourceDigest: "a".repeat(64),
					expectedParentEvidenceVersionId: null,
					idempotencyDigest: "b".repeat(64),
				},
			],
		};
		expect(RecordProviderCostEvidenceInputSchema.safeParse(input).success).toBe(
			true,
		);
		expect(
			RecordProviderCostEvidenceInputSchema.safeParse({
				...input,
				approved: true,
			}).success,
		).toBe(false);
		expect(
			RecordProviderCostEvidenceInputSchema.safeParse({
				...input,
				mode: "append",
			}).success,
		).toBe(false);
		expect(
			RecordProviderCostEvidenceInputSchema.safeParse({
				...input,
				records: [...input.records, ...input.records],
			}).success,
		).toBe(false);
	});
});
