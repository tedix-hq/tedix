import { describe, expect, test } from "bun:test";
import {
	auditProviderCapabilitySnapshot,
	type AuditSnapshot,
} from "./audit-provider-capabilities";

const ORG = "org-1";

function snapshot(partial: Partial<AuditSnapshot>): AuditSnapshot {
	return {
		providers: [
			{
				id: "github",
				descope_app_id: "github",
				descope_app_aliases: null,
			},
			{ id: "notion", descope_app_id: "notion", descope_app_aliases: null },
			{
				id: "google-gmail",
				descope_app_id: "google-gmail",
				descope_app_aliases: null,
			},
			{
				id: "google-calendar",
				descope_app_id: "google-calendar",
				descope_app_aliases: null,
			},
			{
				id: "microsoft-graph-calendar-tedix",
				descope_app_id: "microsoft-graph-ca-tedix-oauth",
				descope_app_aliases: '["ms-graph-calendar"]',
			},
		],
		instances: [],
		orgLimits: [],
		tools: [],
		workspaceResources: [],
		delegations: [],
		...partial,
	};
}

describe("auditProviderCapabilitySnapshot", () => {
	test("flags a delegation with a scope outside the profile and an unknown operation", () => {
		const report = auditProviderCapabilitySnapshot(
			snapshot({
				delegations: [
					{
						id: "del-1",
						organization_id: ORG,
						provider_id: "microsoft-graph-ca-tedix-oauth",
						resource_type: "calendar",
						required_scopes: JSON.stringify(["Mail.Read"]),
						operations: JSON.stringify(["read", "send"]),
						expires_at: "2999-01-01T00:00:00.000Z",
					},
				],
			}),
		);
		expect(report.findings).toHaveLength(2);
		expect(
			report.providers.find(
				(p) => p.providerId === "microsoft-graph-calendar-tedix",
			)!.exceeding,
		).toBe(2);
	});
});
