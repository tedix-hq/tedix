import { describe, expect, it } from "vite-plus/test";
import {
	delegatedMcpScopes,
	getMcpBaseDomain,
	matchesPersistedHomeDelegation,
} from "./mcp-credentials";
import { appHasAihMcpResource } from "../../services/tedi-mcp-access";

const tuple = { tediId: "tedi-cto", runId: "child-run", workItemId: "work-1" };

describe("delegated MCP credential issuer fence", () => {
	it("retains only Work read from an admin tedi profile", () => {
		const scopes = delegatedMcpScopes("org_admin");
		expect(scopes).toContain("mcp:work.read");
		expect(scopes).not.toContain("mcp:work.write");
		expect(scopes).not.toContain("mcp:work.admin");
		expect(scopes).not.toContain("platform:admin");
	});
	it("retains explicit platform authority only from the existing platform admin profile", () => {
		const scopes = delegatedMcpScopes("platform_admin");
		expect(scopes).toContain("platform:admin");
		expect(scopes).toContain("mcp:work.read");
		expect(scopes).not.toContain("mcp:work.write");
		expect(scopes).not.toContain("mcp:work.admin");
		expect(scopes).not.toContain("*");
		expect(scopes).not.toContain("mcp:*");
	});

	it.each(["standard", "org_admin", undefined, null, "unrecognized"])(
		"does not grant platform authority to profile %s",
		(profile) => {
			expect(delegatedMcpScopes(profile)).not.toContain("platform:admin");
		},
	);
	it("accepts an active direct Home dispatch only for its exact child and Work Item", () => {
		const row = {
			status: "running",
			delegatedTediId: tuple.tediId,
			childRunId: tuple.runId,
			metadata: { workItemId: tuple.workItemId },
		};
		expect(matchesPersistedHomeDelegation(row, tuple)).toBe(true);
		expect(
			matchesPersistedHomeDelegation(row, { ...tuple, workItemId: "other" }),
		).toBe(false);
		expect(
			matchesPersistedHomeDelegation({ ...row, status: "completed" }, tuple),
		).toBe(false);
	});

	it("accepts a planned assignment without requiring the child to own the Work Attempt", () => {
		const row = {
			status: "waiting",
			delegatedTediId: null,
			childRunId: null,
			metadata: {
				homePlan: {
					assignments: [
						{
							ownerTediId: tuple.tediId,
							childRunId: tuple.runId,
							workItemId: tuple.workItemId,
							status: "queued",
							dispatchedAt: "2026-09-23T12:00:00.000Z",
						},
					],
				},
			},
		};
		expect(matchesPersistedHomeDelegation(row, tuple)).toBe(true);
		const assignment = row.metadata.homePlan.assignments[0];
		const withCanceledSibling = {
			...row,
			metadata: {
				homePlan: {
					assignments: [
						assignment,
						{
							...assignment,
							childRunId: "canceled-child",
							workItemId: "canceled-work",
							status: "canceled",
						},
					],
				},
			},
		};
		expect(matchesPersistedHomeDelegation(withCanceledSibling, tuple)).toBe(
			true,
		);
		expect(
			matchesPersistedHomeDelegation(withCanceledSibling, {
				...tuple,
				runId: "canceled-child",
				workItemId: "canceled-work",
			}),
		).toBe(false);
		for (const status of [
			"proposed",
			"approved",
			"failed",
			"canceled",
			"completed",
		]) {
			expect(
				matchesPersistedHomeDelegation(
					{
						...row,
						metadata: {
							homePlan: { assignments: [{ ...assignment, status }] },
						},
					},
					tuple,
				),
			).toBe(false);
		}
		expect(
			matchesPersistedHomeDelegation(
				{
					...row,
					metadata: {
						homePlan: { assignments: [{ ...assignment, dispatchedAt: null }] },
					},
				},
				tuple,
			),
		).toBe(false);
		expect(
			matchesPersistedHomeDelegation(row, { ...tuple, tediId: "other" }),
		).toBe(false);
		expect(
			matchesPersistedHomeDelegation(
				{ ...row, metadata: { homePlan: { assignments: [] } } },
				tuple,
			),
		).toBe(false);
	});
});

describe("appHasAihMcpResource", () => {
	it("lists only apps resolve() can mint an AIH credential for", () => {
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: "res_1" } },
			}),
		).toBe(true);
		// Catalog connection-provider proxies and aggregate surfaces carry FGA
		// assignments but no standalone Descope resource; listing them makes
		// every connect fail with missing_descope_aih_resource.
		expect(appHasAihMcpResource({ metadata: { mcpConfig: {} } })).toBe(false);
		expect(appHasAihMcpResource({ metadata: null })).toBe(false);
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: "" } },
			}),
		).toBe(false);
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: "   " } },
			}),
		).toBe(false);
		expect(
			appHasAihMcpResource({
				metadata: { mcpConfig: { descopeResourceId: 42 } },
			}),
		).toBe(false);
	});
});

describe("getMcpBaseDomain", () => {
	it("derives the base domain from the configured MCP_URL", () => {
		expect(
			getMcpBaseDomain({
				ENVIRONMENT: "production",
				MCP_URL: "https://mcp.example.com",
			}),
		).toBe("example.com");
	});
	it("keeps the first-party defaults without a usable MCP_URL", () => {
		expect(
			getMcpBaseDomain({ ENVIRONMENT: "production", MCP_URL: undefined }),
		).toBe("tedix.dev");
		expect(
			getMcpBaseDomain({ ENVIRONMENT: "development", MCP_URL: undefined }),
		).toBe("tedix.tech");
		expect(
			getMcpBaseDomain({
				ENVIRONMENT: "production",
				MCP_URL: "http://localhost:3000",
			}),
		).toBe("tedix.dev");
		expect(
			getMcpBaseDomain({ ENVIRONMENT: "production", MCP_URL: "not a url" }),
		).toBe("tedix.dev");
	});
});
