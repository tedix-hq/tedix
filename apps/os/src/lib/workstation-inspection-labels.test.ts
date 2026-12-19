import {
	RepositoryInspectionSkipReasonSchema,
	RepositoryInspectionTruncationReasonSchema,
} from "@tedix/api-contract/schemas/workstation-repository-inspection";
import { describe, expect, it } from "vite-plus/test";
import {
	skipReasonLabel,
	truncationReasonsLabel,
} from "./workstation-inspection-labels";

describe("workstation inspection labels", () => {
	it("explains byte_limit and invalid_utf8 in plain words", () => {
		expect(truncationReasonsLabel(["byte_limit", "hunk_limit"])).toBe(
			"size limit, change section limit",
		);
		expect(skipReasonLabel("invalid_utf8")).toBe("not valid text");
	});

	it("never shows snake_case for any reason", () => {
		for (const reason of RepositoryInspectionTruncationReasonSchema.options) {
			expect(truncationReasonsLabel([reason])).not.toMatch(/_/);
		}
		for (const reason of RepositoryInspectionSkipReasonSchema.options) {
			expect(skipReasonLabel(reason)).not.toMatch(/_/);
		}
	});
});
