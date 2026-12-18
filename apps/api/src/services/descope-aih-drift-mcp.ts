import type {
	DescopeAihDriftIssue,
	DescopeAihDriftReport,
} from "@tedix/api-contract/schemas/descope-aih";
import {
	constrainToApprovedMcpServerScopes,
	resolveTediAihClientScopesForApp,
} from "../lib/tedi-aih-scopes";
import {
	asRecord,
	cimdDomainPolicies,
	cimdEnabled,
	extractApprovedScopeNames,
	loginFlow,
	normalizeClient,
	normalizeMcpConfig,
	normalizeStrings,
	sessionLifetimes,
	sessionSettingsEnabled,
	type DescopeAihDriftSnapshot,
	type DescopeClient,
} from "./descope-aih-drift-snapshot";

// The only consent flow. Tedix OS preselects the organization named by the
// `tenant` authorization parameter the CLI passes after its organization picker.
const CONSENT_FLOW = "inbound-apps-multi-org-consent";
const TEDIX_CLI_CIMD_DOMAIN = "os.tedix.dev";
const BROAD_SCOPE_NAMES = new Set([
	"platform:admin",
	"mcp:apps",
	"mcp:memory",
	"mcp:skills",
	"mcp:tedis",
	"tedi:admin",
]);

function hasBroadScope(client: DescopeClient): boolean {
	return (client.scopes ?? []).some((scope) => BROAD_SCOPE_NAMES.has(scope));
}

function isTaggedTediClient(client: DescopeClient): boolean {
	return (client.tags ?? []).some((tag) => tag.startsWith("tedi:"));
}

function isPeerTediClient(client: DescopeClient): boolean {
	return (client.tags ?? []).some(
		(tag) => tag.startsWith("peer:") || tag.startsWith("peer-tedi:"),
	);
}

function ownedTagValue(client: DescopeClient, prefix: "tedi:" | "app:") {
	const values = normalizeStrings(client.tags)
		.filter((tag) => tag.startsWith(prefix))
		.map((tag) => tag.slice(prefix.length))
		.filter(Boolean);
	return values.length === 1 ? values[0] : null;
}

export function checkMcpServerDrift(
	snapshot: DescopeAihDriftSnapshot,
	report: DescopeAihDriftReport,
	referencedServerIds: ReadonlySet<string>,
	addIssue: (issue: DescopeAihDriftIssue) => void,
): void {
	const d1AppsBySlug = new Map(snapshot.d1Apps.map((app) => [app.slug, app]));
	const d1TedisById = new Map(snapshot.d1Tedis.map((tedi) => [tedi.id, tedi]));
	const roleByTediAndApp = new Map<string, "operator" | "observer">();
	if (!snapshot.fgaQueryError) {
		const tediIdByDescopeUserId = new Map(
			snapshot.d1Tedis
				.filter((tedi) => tedi.descopeUserId)
				.map((tedi) => [tedi.descopeUserId!, tedi.id]),
		);
		for (const relation of snapshot.fgaRelations) {
			if (
				relation.namespace !== "app" ||
				!relation.target ||
				!["operator", "observer"].includes(relation.relationDefinition)
			) {
				continue;
			}
			const tediId = tediIdByDescopeUserId.get(relation.target);
			if (!tediId) continue;
			const key = `${tediId}:${relation.resource}`;
			if (
				relation.relationDefinition === "operator" ||
				!roleByTediAndApp.has(key)
			) {
				roleByTediAndApp.set(
					key,
					relation.relationDefinition as "operator" | "observer",
				);
			}
		}
	}

	for (const server of snapshot.servers) {
		const clients = snapshot.clientsByServerId.get(server.id) ?? [];
		report.summary.mcpClients += clients.length;
		const normalizedClients = clients.map(normalizeClient);
		const untaggedClients = normalizedClients.filter(
			(client) => client.tags.length === 0,
		);
		const broadClients = clients.filter(hasBroadScope);
		const codexClients = normalizedClients.filter(
			(client) => client.name?.toLowerCase() === "codex",
		);
		const unverifiedDevtoolClients = normalizedClients.filter(
			(client) =>
				client.status !== "verified" &&
				(client.tags.includes("purpose:devtool") ||
					["codex", "claude code", "mcpjam"].includes(
						(client.name ?? "").toLowerCase(),
					)),
		);
		for (const client of normalizedClients.filter(
			(candidate) =>
				isTaggedTediClient(candidate) && !isPeerTediClient(candidate),
		)) {
			const tediId = ownedTagValue(client, "tedi:");
			const appSlug = ownedTagValue(client, "app:");
			const tedi = tediId ? d1TedisById.get(tediId) : undefined;
			const app = appSlug ? d1AppsBySlug.get(appSlug) : undefined;
			if (!tediId || !appSlug || !tedi || !app) {
				addIssue({
					severity: "warning",
					code: "tedi_mcp_client_ownership_tag_drift",
					resourceType: "mcp_client",
					resourceId: client.id || client.clientId,
					resourceName: client.name,
					message: `Managed tedi MCP client ${client.name ?? client.id} has incomplete or stale ownership tags.`,
					details: {
						tediId: tediId ?? null,
						appSlug: appSlug ?? null,
						tags: client.tags,
					},
				});
				continue;
			}
			if (snapshot.fgaQueryError) continue;
			const role = roleByTediAndApp.get(`${tedi.id}:${app.id}`);
			if (!role) {
				addIssue({
					severity: "critical",
					code: "tedi_mcp_client_assignment_missing",
					resourceType: "mcp_client",
					resourceId: client.id || client.clientId,
					resourceName: client.name,
					message: `Managed tedi MCP client ${client.name ?? client.id} has no matching live FGA assignment.`,
					details: { tediId: tedi.id, appId: app.id, appSlug: app.slug },
				});
				continue;
			}
			const expectedScopes = constrainToApprovedMcpServerScopes(
				resolveTediAihClientScopesForApp({
					app,
					role,
					tedi,
				}),
				server.approvedScopes,
			);
			const actualScopes = normalizeStrings(client.scopes);
			const expectedScopeSet = new Set(expectedScopes);
			const actualScopeSet = new Set(actualScopes);
			const missingScopes = expectedScopes.filter(
				(scope) => !actualScopeSet.has(scope),
			);
			const extraScopes = actualScopes.filter(
				(scope) => !expectedScopeSet.has(scope),
			);
			if (missingScopes.length === 0 && extraScopes.length === 0) continue;
			addIssue({
				severity: extraScopes.length > 0 ? "critical" : "warning",
				code:
					extraScopes.length > 0
						? "tedi_mcp_client_scope_overgrant"
						: "tedi_mcp_client_scope_missing",
				resourceType: "mcp_client",
				resourceId: client.id || client.clientId,
				resourceName: client.name,
				message: `Managed tedi MCP client ${client.name ?? client.id} does not match the exact ${role} scope set for ${app.slug}.`,
				details: {
					tediId: tedi.id,
					appId: app.id,
					appSlug: app.slug,
					role,
					expectedScopes,
					actualScopes,
					missingScopes,
					extraScopes,
				},
			});
		}
		const flowFromLogin = loginFlow(server);
		const flowFromDcr = server.dynamicRegistration?.flowId || null;
		const disablesApprovedScopesAsDefault =
			server.dynamicRegistration?.disableApprovedScopesAsDefault === true;

		report.mcpServers.push({
			id: server.id,
			name: server.name,
			audienceWhitelist: server.audienceWhitelist ?? [],
			loginPageURL: server.loginPageURL ?? server.loginPageUrl ?? null,
			dynamicRegistrationFlowId: flowFromDcr,
			disableApprovedScopesAsDefault: disablesApprovedScopesAsDefault,
			skipConsentScreen: server.skipConsentScreen === true,
			cimdEnabled: cimdEnabled(server),
			cimdDomainPolicies: cimdDomainPolicies(server),
			sessionSettingsEnabled: sessionSettingsEnabled(server),
			sessionLifetimes: sessionLifetimes(server),
			tags: [...((asRecord(server).tags as string[] | undefined) ?? [])].sort(),
			hasLogo: Boolean(asRecord(server).logo),
			approvedScopes: extractApprovedScopeNames(server.approvedScopes),
			clientCount: clients.length,
			verifiedClientCount: normalizedClients.filter(
				(client) => client.status === "verified",
			).length,
			unverifiedClientCount: normalizedClients.filter(
				(client) => client.status !== "verified",
			).length,
			untaggedClientCount: untaggedClients.length,
			broadClientCount: broadClients.length,
			codexClientCount: codexClients.length,
			taggedTediClientCount: clients.filter(isTaggedTediClient).length,
			sessionClientCount: clients.filter((client) =>
				(client.tags ?? []).some((tag) =>
					tag.startsWith("external-agent-session:"),
				),
			).length,
		});

		if (!referencedServerIds.has(server.id)) {
			addIssue({
				severity: "warning",
				code: "descope_mcp_server_unreferenced",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} is not referenced by a D1 app or tedi row.`,
			});
		}

		for (const app of snapshot.d1Apps) {
			if (app.descopeResourceId !== server.id) continue;
			const declaration = asRecord(
				normalizeMcpConfig(app.metadata).sessionSettings,
			);
			if (typeof declaration.enabled !== "boolean") continue;
			const expected: Record<string, string | number | boolean> = {
				enabled: declaration.enabled,
				...sessionLifetimes({ sessionSettings: declaration }),
			};
			const actual = asRecord(server.sessionSettings);
			// Disabled overrides retain stale values that are not effective settings.
			const fields = expected.enabled ? Object.keys(expected) : ["enabled"];
			const mismatches = fields.filter((field) =>
				field === "enabled"
					? expected.enabled !== sessionSettingsEnabled(server)
					: expected[field] !== actual[field],
			);
			if (mismatches.length === 0) continue;
			addIssue({
				severity: "warning",
				code: "mcp_server_session_settings_drift",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} session settings differ from D1 app ${app.slug}. Review the declared configuration before changing templates or lifetimes.`,
				details: {
					appId: app.id,
					mismatches,
					expected,
					actual: {
						enabled: sessionSettingsEnabled(server),
						...(sessionSettingsEnabled(server) ? sessionLifetimes(server) : {}),
					},
				},
			});
		}

		if (flowFromLogin && flowFromLogin !== CONSENT_FLOW) {
			addIssue({
				severity: "warning",
				code: "mcp_server_login_flow_repeats_tenant_selection",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} uses login flow ${flowFromLogin}; expected ${CONSENT_FLOW}, the only consent flow.`,
				details: { flow: flowFromLogin },
			});
		}

		if (server.skipConsentScreen === true) {
			addIssue({
				severity: "warning",
				code: "mcp_server_skips_consent_screen",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} skips the consent screen, so its tokens carry no organization choice and \`tedix login\` rejects them. Re-register or reconcile the server to restore the screen.`,
			});
		}

		const cimdPolicies = cimdDomainPolicies(server);
		if (!cimdEnabled(server) || !cimdPolicies.includes(TEDIX_CLI_CIMD_DOMAIN)) {
			addIssue({
				severity: "warning",
				code: "mcp_server_cli_cimd_unavailable",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} does not allow verified Tedix CLI client metadata from ${TEDIX_CLI_CIMD_DOMAIN}.`,
				details: {
					cimdEnabled: cimdEnabled(server),
					cimdDomainPolicies: cimdPolicies,
					requiredDomain: TEDIX_CLI_CIMD_DOMAIN,
				},
			});
		}

		if (cimdPolicies.includes("*")) {
			addIssue({
				severity: "warning",
				code: "mcp_server_cimd_wildcard_domain",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} accepts client metadata documents from any domain. Tedix registration never writes this policy and reconciliation preserves it, so remove it in Descope.`,
				details: { cimdDomainPolicies: cimdPolicies },
			});
		}

		if (broadClients.length > 0 && untaggedClients.length > 0) {
			addIssue({
				severity: "warning",
				code: "broad_untagged_mcp_clients",
				resourceType: "mcp_server",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} has ${broadClients.length} broad-scope clients and ${untaggedClients.length} untagged clients.`,
				details: {
					broadClientCount: broadClients.length,
					untaggedClientCount: untaggedClients.length,
				},
			});
		}

		if (unverifiedDevtoolClients.length > 0) {
			addIssue({
				severity: "warning",
				code: "unverified_devtool_mcp_clients",
				resourceType: "mcp_client",
				resourceId: server.id,
				resourceName: server.name,
				message: `Descope MCP server ${server.name} has ${unverifiedDevtoolClients.length} unverified devtool clients; users will see the unverified application warning during consent.`,
				details: {
					clients: unverifiedDevtoolClients.map((client) => ({
						id: client.id,
						name: client.name,
						status: client.status,
						scopes: client.scopes,
						tags: client.tags,
					})),
				},
			});
		}

		// Client cardinality is not drift: Tedix intentionally creates one client
		// per managed tedi and external-agent session, alongside CI and interactive
		// devtools. The ownership, scope, and verification checks above
		// identify unsafe clients without flagging a healthy multi-client server.
	}
	report.mcpServers.sort((a, b) => a.name.localeCompare(b.name));
}
