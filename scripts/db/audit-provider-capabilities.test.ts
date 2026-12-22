import { expect, test } from "bun:test";
import { auditProviderCapabilitySnapshot } from "./audit-provider-capabilities";

test("reports both delegation violations under the canonical provider", () => {
	const { findings } = auditProviderCapabilitySnapshot({
		providers: [
			{
				id: "microsoft-graph-calendar-tedix",
				descope_app_id: "microsoft-graph-ca-tedix-oauth",
				descope_app_aliases: null,
			},
		],
		instances: [],
		orgLimits: [],
		tools: [],
		workspaceResources: [],
		delegations: [
			{
				id: "del-1",
				organization_id: "org-1",
				provider_id: "microsoft-graph-ca-tedix-oauth",
				resource_type: "calendar",
				required_scopes: JSON.stringify(["Mail.Read"]),
				operations: JSON.stringify(["read", "send"]),
				expires_at: "2999-01-01T00:00:00.000Z",
			},
		],
	});

	const delegation = {
		kind: "delegation",
		id: "del-1",
		providerId: "microsoft-graph-calendar-tedix",
	};
	expect(findings).toHaveLength(2);
	expect(findings).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				...delegation,
				detail: expect.stringContaining("Mail.Read"),
			}),
			expect.objectContaining({
				...delegation,
				detail: expect.stringContaining("send"),
			}),
		]),
	);
});
