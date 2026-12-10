import { describe, expect, it } from "vite-plus/test";
import { buildDescopeAihDriftReport } from "./descope-aih-drift";

describe("buildDescopeAihDriftReport", () => {
	it("compares managed tedi clients with the exact live FGA role scope set", () => {
		const report = buildDescopeAihDriftReport({
			checkedAt: "2026-08-20T00:00:00.000Z",
			projectId: "project-id",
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
			outboundApps: [],
			tenants: [],
			roles: [],
			fgaRelations: [
				{
					target: "descope-user-1",
					relationDefinition: "observer",
					namespace: "app",
					resource: "app-1",
				},
			],
			fgaQueryError: null,
			providers: [],
			d1Apps: [
				{
					id: "app-1",
					slug: "app-one",
					name: "App One",
					descopeResourceId: "server-1",
					authMode: "authenticated",
					codeMode: true,
					connectionProviderId: null,
					metadata: {},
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

		const issue = report.issues.find(
			(candidate) => candidate.code === "tedi_mcp_client_scope_overgrant",
		);
		expect(issue?.severity).toBe("critical");
		expect(issue?.details).toMatchObject({
			role: "observer",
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
		});
	});

	it("flags missing D1 resources, unsafe clients, bad flows, and provider drift", () => {
		const report = buildDescopeAihDriftReport({
			checkedAt: "2026-05-22T00:00:00.000Z",
			projectId: "project-id",
			servers: [
				{
					id: "server-live",
					name: "Tedix Unified",
					sessionSettings: { enabled: true, sessionTokenExpiration: 600 },
					audienceWhitelist: ["https://tedix-unified.mcp.tedix.dev/mcp"],
					loginPageURL:
						"https://auth.tedix.dev/login/project-id?flow=inbound-apps-multi-org-consent",
					dynamicRegistration: {
						flowId: "",
						disableApprovedScopesAsDefault: true,
					},
					approvedScopes: {
						connectionsScopes: [
							{ name: "platform:admin" },
							{ name: "mcp:observe" },
						],
					},
				},
				{
					id: "server-bad-flow",
					name: "Tedi CMO",
					audienceWhitelist: ["https://cmo.tedi.tedix.dev/mcp"],
					loginPageURL:
						"https://auth.tedix.dev/login/project-id?flow=sign-up-or-in",
					skipConsentScreen: true,
					dynamicRegistration: { flowId: "sign-up-or-in" },
					approvedScopes: {
						connectionsScopes: [{ name: "tedi:admin" }],
					},
				},
			],
			clientsByServerId: new Map([
				[
					"server-live",
					Array.from({ length: 11 }, (_, index) => ({
						id: `client-${index}`,
						name: index === 0 ? "tedi:cto:abc" : "Codex",
						mcpServerId: "server-live",
						status: "verified",
						scopes: index === 10 ? [] : ["platform:admin"],
						tags: index === 0 ? ["tedi:abc", "app:tedix-unified"] : [],
					})),
				],
				["server-bad-flow", []],
			]),
			outboundApps: [
				{
					id: "descope-api-key",
					name: "Descope API Key",
					appType: "apikey",
					logo: "data:image/png;base64,logo",
					defaultScopes: [],
				},
				{
					id: "todoist",
					name: "Todoist",
					appType: "oauth",
					useDcr: false,
					logo: null,
					defaultScopes: ["data:read_write"],
				},
			],
			tenants: [{ id: "org_tedix", name: "Tedix" }],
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
			fgaQueryError: null,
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
				{
					id: "app-live",
					slug: "tedix-unified",
					name: "Tedix Unified",
					descopeResourceId: "server-live",
					authMode: "authenticated",
					codeMode: true,
					connectionProviderId: "github-pat-key",
				},
				{
					id: "app-missing",
					slug: "missing-provider-app",
					name: "Missing Provider App",
					descopeResourceId: "server-missing",
					authMode: "authenticated",
					codeMode: true,
					connectionProviderId: "missing-provider",
				},
			],
			d1Tedis: [
				{
					id: "tedi-cmo",
					slug: "cmo",
					name: "cmo",
					descopeMcpResourceId: "server-bad-flow",
					descopeUserId: "U123",
				},
			],
		});

		expect(report.issues.map((issue) => issue.code)).not.toContain(
			"mcp_client_empty_scopes",
		);
		expect(report.summary).toMatchObject({
			mcpServers: 2,
			mcpClients: 11,
			outboundApps: 2,
			d1AppsWithDescopeResource: 2,
			d1TedisWithDescopeResource: 1,
		});
		expect(report.issues.map((issue) => issue.code)).toEqual(
			expect.arrayContaining([
				"d1_descope_resource_missing",
				"broad_untagged_mcp_clients",
				"mcp_server_login_flow_repeats_tenant_selection",
				"mcp_server_cli_cimd_unavailable",
				"connection_provider_missing",
				"connection_provider_registry_missing",
				"connection_provider_dcr_drift",
				"connection_provider_logo_missing",
				"descope_roles_without_permissions",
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
		expect(report.connectionProviders).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					providerId: "github-pat-key",
					appSlugs: ["tedix-unified"],
					backing: "missing",
					expectedType: "api_key",
				}),
				expect.objectContaining({
					providerId: "missing-provider",
					appSlugs: ["missing-provider-app"],
					backing: "missing",
				}),
				expect.objectContaining({
					providerId: "todoist",
					appSlugs: [],
					backing: "descope",
					expectedType: "oauth",
					actualType: "oauth",
					expectedUseDcr: true,
					actualUseDcr: false,
					hasLogo: false,
				}),
			]),
		);
	});

	/**
	 * The pairing that made this audit lie: the warning below is the ONLY signal
	 * that the relation half of the report is untrustworthy, and it is raised
	 * solely from `fgaQueryError`. `queryTediRelations` used to return `[]` on a
	 * non-ok Descope response without throwing, so the caller's catch never ran,
	 * this warning never fired, and an outage rendered as a clean report.
	 */
});
