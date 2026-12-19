import { describe, expect, it } from "vite-plus/test";
import { buildDescopeAihDriftReport } from "./descope-aih-drift";
import type { DescopeAihDriftSnapshot } from "./descope-aih-drift-snapshot";

function buildReport(snapshot: Partial<DescopeAihDriftSnapshot>) {
	return buildDescopeAihDriftReport({
		checkedAt: "2026-08-20T00:00:00.000Z",
		projectId: "project-id",
		servers: [],
		clientsByServerId: new Map(),
		outboundApps: [],
		tenants: [],
		roles: [],
		fgaRelations: [],
		providers: [],
		d1Apps: [],
		d1Tedis: [],
		...snapshot,
	});
}

describe("buildDescopeAihDriftReport", () => {
	it("compares managed tedi clients with the exact live FGA role scope set", () => {
		const report = buildReport({
			servers: [
				{
					id: "server-1",
					name: "App One",
					approvedScopes: {
						connectionsScopes: [
							{ name: "connections.read", optional: true },
							{ name: "connections.execute" },
							{ name: "mcp:catalog.read" },
							{ name: "mcp:observe.read" },
						],
					},
				},
			],
			clientsByServerId: new Map([
				[
					"server-1",
					[
						{
							id: "client-1",
							name: "tedi:cto:tedi-1",
							status: "verified",
							scopes: [
								"mcp:catalog",
								"mcp:observe",
								"connections.execute",
								"platform:admin",
							],
							tags: ["tedi:tedi-1", "app:app-one"],
						},
					],
				],
			]),
			fgaRelations: [
				{
					target: "descope-user-1",
					relationDefinition: "observer",
					namespace: "app",
					resource: "app-1",
				},
			],
			d1Apps: [
				{
					id: "app-1",
					slug: "app-one",
					name: "App One",
					descopeResourceId: "server-1",
					authMode: "authenticated",
					codeMode: true,
					connectionProviderId: null,
				},
			],
			d1Tedis: [
				{
					id: "tedi-1",
					slug: "cto",
					name: "CTO",
					descopeMcpResourceId: null,
					descopeUserId: "descope-user-1",
					mcpCapabilityProfile: "standard",
				},
			],
		});

		expect(report.issues).toContainEqual(
			expect.objectContaining({
				code: "tedi_mcp_client_scope_overgrant",
				resourceId: "client-1",
				severity: "critical",
				details: expect.objectContaining({
					expectedScopes: [
						"connections.read",
						"mcp:catalog.read",
						"mcp:observe.read",
					],
					extraScopes: [
						"connections.execute",
						"mcp:catalog",
						"mcp:observe",
						"platform:admin",
					],
				}),
			}),
		);
	});

	it("flags missing D1 resources, unsafe clients, bad flows, and provider drift", () => {
		const app = {
			id: "app-live",
			slug: "tedix-unified",
			name: "Tedix Unified",
			descopeResourceId: "server-live",
			authMode: "authenticated",
			codeMode: true,
			connectionProviderId: "github-pat-key",
		};
		const report = buildReport({
			servers: [
				{
					id: "server-live",
					name: app.name,
					loginPageURL:
						"https://auth.example.com/login?flow=inbound-apps-multi-org-consent",
				},
				{
					id: "server-bad-flow",
					name: "Tedi CMO",
					loginPageURL: "https://auth.example.com/login?flow=sign-up-or-in",
					skipConsentScreen: true,
				},
			],
			clientsByServerId: new Map([
				[
					"server-live",
					[{ id: "untagged-client", scopes: ["platform:admin"] }],
				],
			]),
			outboundApps: [
				{
					id: "todoist",
					appType: "oauth",
					useDcr: false,
					defaultScopes: ["data:read_write"],
				},
			],
			roles: [
				{ name: "platform-admin", permissionNames: ["platform:admin"] },
				{ name: "tedi", permissionNames: [] },
				{ name: "legacy-empty-role", permissionsNames: [] },
			],
			fgaRelations: [
				{
					target: "U123",
					relationDefinition: "operator",
					namespace: "app",
					resource: "deleted-app",
				},
			],
			providers: [
				{
					id: "github-pat-key",
					name: "GitHub Personal Access Token",
					description: "",
					icon: "",
					category: "development",
					type: "api_key",
					requiredScopes: [],
					supportedScopes: ["tenant", "user"],
					recommendedScope: "user",
					descopeAppId: "github-pat-key",
				},
				{
					id: "todoist",
					name: "Todoist",
					description: "",
					icon: "https://www.todoist.com/favicon.ico",
					category: "productivity",
					type: "oauth",
					requiredScopes: ["data:read_write"],
					supportedScopes: ["tenant", "user"],
					recommendedScope: "user",
					descopeAppId: "todoist",
					oauthConfig: {
						authorizationUrl: "https://todoist.com/oauth/authorize",
						tokenUrl: "https://todoist.com/oauth/access_token",
						useDcr: true,
						dcrUrl: "https://todoist.com/oauth/register",
					},
				},
			],
			d1Apps: [
				app,
				{
					...app,
					id: "app-missing",
					slug: "missing-provider-app",
					name: "Missing Provider App",
					descopeResourceId: "server-missing",
					connectionProviderId: "missing-provider",
				},
			],
		});

		expect(report.issues.map((issue) => issue.code)).toEqual(
			expect.arrayContaining([
				"d1_descope_resource_missing",
				"broad_untagged_mcp_clients",
				"mcp_server_cli_cimd_unavailable",
				"connection_provider_registry_missing",
				"connection_provider_logo_missing",
				"fga_relation_missing_d1_app",
			]),
		);
		expect(
			report.issues
				.filter(
					(issue) =>
						issue.code === "mcp_server_login_flow_repeats_tenant_selection",
				)
				.map((issue) => issue.resourceId),
		).toEqual(["server-bad-flow"]);
		// A skipped consent screen issues tokens without the organization claim.
		expect(
			report.issues
				.filter((issue) => issue.code === "mcp_server_skips_consent_screen")
				.map((issue) => issue.resourceId),
		).toEqual(["server-bad-flow"]);
		expect(
			report.issues.find(
				(issue) => issue.code === "descope_roles_without_permissions",
			)?.details,
		).toEqual({ roles: ["legacy-empty-role"] });
		expect(report.issues).toContainEqual(
			expect.objectContaining({
				code: "connection_provider_missing",
				resourceId: "missing-provider",
				details: { appSlugs: ["missing-provider-app"] },
			}),
		);
		expect(report.issues).toContainEqual(
			expect.objectContaining({
				code: "connection_provider_dcr_drift",
				resourceId: "todoist",
				details: expect.objectContaining({
					expectedUseDcr: true,
					actualUseDcr: false,
				}),
			}),
		);
	});
});
