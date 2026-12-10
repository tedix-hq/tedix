import { describe, expect, it } from "vite-plus/test";
import { workApprovalsContract } from "./work-approvals";

describe("Work approvals contract", () => {
	function inputSchema(name: keyof typeof workApprovalsContract) {
		return workApprovalsContract[name]["~orpc"].inputSchemas[0]!;
	}

	const validPropose = {
		workItemId: "00000000-0000-4000-8000-000000000001",
		workItemVersion: 1,
		proposal: { summary: "Ship the reviewed change" },
		authorityKey: "deploy:production",
		approverType: "user",
		approverId: "owner@example.com",
		requestRationale: "Release the reviewed change",
		expiresAt: "2099-01-01T00:00:00.000Z",
	};

	it("keeps server-only resolution fences off public proposal and decision inputs", () => {
		const proposalShape = inputSchema("propose");
		const decisionShape = inputSchema("decide");
		expect(
			proposalShape.safeParse({
				...validPropose,
				resolutionFence: "00000000-0000-4000-8000-000000000099",
			}).success,
		).toBe(false);
		expect(
			decisionShape.safeParse({
				proposalId: "00000000-0000-4000-8000-000000000001",
				expectedProposalVersion: 1,
				decision: "approved",
				rationale: "Approved",
				resolutionFence: "00000000-0000-4000-8000-000000000099",
			}).success,
		).toBe(false);
	});
});
