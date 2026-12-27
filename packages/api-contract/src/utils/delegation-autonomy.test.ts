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
			{},
			{ version: 2, maxRisk: "medium" },
			{ version: 1, maxRisk: "critical" },
		])
			expect(
				parseKernelGovernancePolicy({ autonomy }).autonomy,
			).toBeUndefined();
		expect(
			decideAutonomousAction({ risk: "low", content: "Research" }).autoApprove,
		).toBe(false);
	});

	it("lets an organization's auto mode run high-risk work but not critical or reserved actions", () => {
		const auto = parseKernelGovernancePolicy({
			autonomy: { version: 1, maxRisk: "high" },
		}).autonomy;
		expect(
			decideAutonomousAction({
				policy: auto,
				risk: "high",
				content: "Research",
			}).autoApprove,
		).toBe(true);
		for (const risk of ["critical", "unknown"] as const)
			expect(
				decideAutonomousAction({ policy: auto, risk, content: "Research" })
					.autoApprove,
			).toBe(false);
		expect(
			decideAutonomousAction({
				policy: auto,
				risk: "high",
				content: "Delete the production database.",
			}).autoApprove,
		).toBe(false);
	});

	it("starts a delegation in auto mode whatever its brief says, but still rates a tool call by its words", () => {
		const auto = { version: 1 as const, maxRisk: "high" as const };
		const content = "Commit the fix, then publish it and delete the branch.";
		expect(
			decideAutonomousAction({
				policy: auto,
				risk: "high",
				content,
				classId: "delegation:embodied",
			}).autoApprove,
		).toBe(true);
		expect(
			decideAutonomousAction({
				policy: auto,
				risk: "medium",
				content,
				classId: "native:exec",
			}).autoApprove,
		).toBe(true);
		for (const classId of ["native:browser_execute", "tool:gmail:send"])
			expect(
				decideAutonomousAction({ policy: auto, risk: "high", content, classId })
					.autoApprove,
			).toBe(false);
		expect(
			decideAutonomousAction({
				policy,
				risk: "medium",
				content,
				classId: "delegation:embodied",
			}).autoApprove,
		).toBe(false);
	});

	it.each([
		[
			"Review the open Work board and post a summary. Escalate to the owner only: money, legal, identity, credential revokes, production deletions.",
			true,
		],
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
