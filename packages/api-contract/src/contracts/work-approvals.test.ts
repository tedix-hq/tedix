import { describe, expect, it } from "vite-plus/test";
import { workApprovalsContract } from "./work-approvals";

describe("Work approvals contract", () => {
	const fence = { resolutionFence: "00000000-0000-4000-8000-000000000099" };

	function issuesFor(
		name: "propose" | "decide",
		input: Record<string, unknown>,
	) {
		return workApprovalsContract[name]["~orpc"].inputSchemas[0]!.safeParse(
			input,
		).error?.issues;
	}

	it("keeps server-only resolution fences off public proposal and decision inputs", () => {
		const rejectedFence = [
			expect.objectContaining({
				code: "unrecognized_keys",
				keys: ["resolutionFence"],
			}),
		];
		expect(
			issuesFor("propose", {
				workItemId: "00000000-0000-4000-8000-000000000001",
				workItemVersion: 1,
				proposal: { summary: "Ship the reviewed change" },
				authorityKey: "deploy:production",
				approverType: "user",
				approverId: "owner@example.com",
				requestRationale: "Release the reviewed change",
				expiresAt: "2099-01-01T00:00:00.000Z",
				...fence,
			}),
		).toEqual(rejectedFence);
		expect(
			issuesFor("decide", {
				proposalId: "00000000-0000-4000-8000-000000000001",
				expectedProposalVersion: 1,
				decision: "approved",
				rationale: "Approved",
				...fence,
			}),
		).toEqual(rejectedFence);
	});
});
