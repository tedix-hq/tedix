import { describe, expect, it } from "vite-plus/test";
import {
	acceptedWorkRiskLevel,
	workAcceptanceLabels,
} from "./acceptance-labels";

const task = {
	workKind: "operations",
	riskLevel: "low",
	description: null,
} as const;

describe("risk at Work acceptance", () => {
	it.each([
		"Write one short sentence that explains what a sign-in page is. Change nothing.",
		"Summarize the permissions and access grants for workspace members.",
		"Draft instructions for how to grant and revoke permissions.",
		"Explain how a log-in page handles authentication and authorization.",
		"Use permissions.list_grants to summarize who has access.",
		"Could you please update the sign-in settings guide?",
		"Remove the outdated permissions documentation.",
		"I need you to summarize why the guest's permissions need to be revoked.",
		"The guest permissions guide needs to be updated.",
	])("keeps a text-only or read-only request low risk: %s", (title) => {
		const item = { ...task, title };
		const done =
			"The answer describes sign-in or permissions in plain language.";
		expect(acceptedWorkRiskLevel(item, done)).toBe("low");
		expect(workAcceptanceLabels(item, done).routingRisk).toBe("low");
	});

	it.each([
		"Change the sign-in settings to require MFA.",
		"Please revoke the guest's workspace access.",
		"Could you please revoke the guest's workspace access?",
		"I need you to revoke the guest's permissions.",
		"The guest's permissions need to be revoked.",
		"Single sign-on settings should be updated.",
		"Update the access guide and revoke the guest's workspace access.",
		"Grant Riley editor access to the project.",
		"Remove Riley from the workspace.",
		"Change who can sign in to the trial workspace.",
		"Draft a short guide on how to request access, then revoke the guest's permissions.",
		"Use organizations.update_member_role to make Riley a viewer.",
	])("keeps an access-changing request high risk: %s", (description) => {
		const item = {
			...task,
			title: "Handle the workspace request",
			description,
		};
		expect(acceptedWorkRiskLevel(item)).toBe("high");
		expect(workAcceptanceLabels(item).routingRisk).toBe("high");
	});

	it.each([
		[
			"Summarize the sign-in settings",
			"MFA must be enabled for administrators.",
			"low",
		],
		[
			"Update the permissions guide",
			"Guest permissions must be revoked after checkout.",
			"low",
		],
		[
			"Summarize the sign-in settings",
			"Turn on MFA for the workspace.",
			"high",
		],
		[
			"Draft an access guide",
			"The guide is ready and guest permissions must be revoked.",
			"high",
		],
	] as const)(
		"uses the requested scope to interpret the outcome of %s",
		(title, done, risk) => {
			const item = { ...task, title };
			expect(acceptedWorkRiskLevel(item, done)).toBe(risk);
			expect(workAcceptanceLabels(item, done).routingRisk).toBe(risk);
		},
	);
});
