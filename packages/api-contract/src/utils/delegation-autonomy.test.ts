import { describe, expect, it } from "vite-plus/test";
import { decideAutonomousAction } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import { parseKernelGovernancePolicy } from "@tedix/api-contract/utils/kernel-write-approval";

const policy = { version: 1 as const, maxRisk: "medium" as const };
describe("critical-only autonomy v1", () => {
	it("fails closed for high/critical/unknown risk and malformed or missing policy", () => {
		for (const risk of ["high", "critical", "unknown"] as const)
			expect(
				decideAutonomousAction({ policy, risk, content: "Research" })
					.autoApprove,
			).toBe(false);
		for (const autonomy of [
			undefined,
			{},
			{ version: 2, maxRisk: "medium" },
			{ version: 1, maxRisk: "high" },
		])
			expect(
				parseKernelGovernancePolicy({ autonomy }).autonomy,
			).toBeUndefined();
		expect(
			decideAutonomousAction({ risk: "low", content: "Research" }).autoApprove,
		).toBe(false);
	});

	it.each([
		[
			"Review the open Work board and post a summary. Escalate to the owner only: money, legal, identity, credential revokes, production deletions.",
			true,
		],
		[
			"Triage the queue. Escalate only: money, legal, identity, deletions",
			true,
		],
		["Delete the production database", false],
		["Escalate to the owner: delete the production database.", false],
		["Escalate only: money. Then pay the supplier invoice.", false],
	])(
		"rates the requested action, not an escalation list: %s",
		(content, autoApprove) => {
			expect(
				decideAutonomousAction({ policy, risk: "low", content }).autoApprove,
			).toBe(autoApprove);
		},
	);
});
