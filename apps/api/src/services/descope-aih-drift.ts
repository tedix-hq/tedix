import type {
	DescopeAihDriftIssue,
	DescopeAihDriftReport,
} from "@tedix/api-contract/schemas/descope-aih";
import { readDescopeRolePermissionNames } from "@tedix/auth/descope-rbac-snapshot";
import { checkMcpServerDrift } from "./descope-aih-drift-mcp";
import { checkConnectionProviderDrift } from "./descope-aih-drift-providers";
import { checkAppServerDrift } from "./descope-aih-drift-reconcile";
import type {
	DescopeAihDriftSnapshot,
	DescopeOutboundApp,
} from "./descope-aih-drift-snapshot";

export function buildDescopeAihDriftReport(
	snapshot: DescopeAihDriftSnapshot,
): DescopeAihDriftReport {
	const serverIds = new Set(snapshot.servers.map((server) => server.id));
	const referencedServerIds = new Set<string>();
	const d1AppIds = new Set(snapshot.d1Apps.map((app) => app.id));

	const d1Apps = snapshot.d1Apps
		.filter((app) => app.descopeResourceId)
		.map((app) => {
			referencedServerIds.add(app.descopeResourceId!);
			return {
				id: app.id,
				slug: app.slug,
				name: app.name,
				descopeResourceId: app.descopeResourceId!,
				authMode: app.authMode,
				codeMode: app.codeMode,
				connectionProviderId: app.connectionProviderId,
			};
		})
		.sort((a, b) => a.slug.localeCompare(b.slug));

	const d1Tedis = snapshot.d1Tedis
		.filter((tedi) => tedi.descopeMcpResourceId)
		.map((tedi) => {
			referencedServerIds.add(tedi.descopeMcpResourceId!);
			return {
				id: tedi.id,
				slug: tedi.slug,
				name: tedi.name,
				descopeMcpResourceId: tedi.descopeMcpResourceId!,
				descopeUserId: tedi.descopeUserId,
			};
		})
		.sort((a, b) => a.slug.localeCompare(b.slug));

	const report: DescopeAihDriftReport = {
		checkedAt: snapshot.checkedAt,
		projectId: snapshot.projectId,
		summary: {
			mcpServers: snapshot.servers.length,
			mcpClients: 0,
			outboundApps: snapshot.outboundApps.length,
			tenants: snapshot.tenants.length,
			roles: snapshot.roles.length,
			d1AppsWithDescopeResource: d1Apps.length,
			d1TedisWithDescopeResource: d1Tedis.length,
			issues: { critical: 0, warning: 0, info: 0 },
		},
		issues: [],
		mcpServers: [],
		d1Apps,
		d1Tedis,
		outboundApps: snapshot.outboundApps
			.filter((app): app is DescopeOutboundApp & { id: string } => !!app.id)
			.map((app) => ({
				id: app.id,
				name: app.name ?? null,
				appType: app.appType ?? null,
				hasClientId: Boolean(app.clientId),
				hasClientSecret: Boolean(app.clientSecret),
				hasLogo: Boolean(app.logo),
				useDcr: app.useDcr ?? null,
				dcrUrl: app.dcrUrl ?? null,
				authorizationUrl: app.authorizationUrl ?? null,
				tokenUrl: app.tokenUrl ?? null,
				defaultScopes: [...(app.defaultScopes ?? [])].sort(),
			}))
			.sort((a, b) => a.id.localeCompare(b.id)),
		connectionProviders: [],
	};

	const addIssue = (issue: DescopeAihDriftIssue) => {
		report.issues.push(issue);
		report.summary.issues[issue.severity] += 1;
	};

	checkAppServerDrift(snapshot, d1Apps, addIssue);

	for (const tedi of d1Tedis) {
		if (!serverIds.has(tedi.descopeMcpResourceId)) {
			addIssue({
				severity: "critical",
				code: "d1_tedi_resource_missing",
				resourceType: "d1_tedi",
				resourceId: tedi.id,
				resourceName: tedi.slug,
				message: `D1 tedi ${tedi.slug} points at missing Descope MCP server ${tedi.descopeMcpResourceId}.`,
				details: { descopeMcpResourceId: tedi.descopeMcpResourceId },
			});
		}
	}

	checkMcpServerDrift(snapshot, report, referencedServerIds, addIssue);
	checkConnectionProviderDrift(snapshot, report, addIssue);

	const rolesWithoutPermissions = snapshot.roles.filter(
		// `tedi` is an identity-class marker for user-bound access keys. Runtime
		// authority comes from the D1 capability profile and FGA, and tenant roles
		// are deliberately omitted from tedi JWTs. Its empty permission set is the
		// expected fail-closed configuration, not drift.
		(role) =>
			role.name !== "tedi" && readDescopeRolePermissionNames(role).length === 0,
	);
	if (rolesWithoutPermissions.length > 0) {
		addIssue({
			severity: "info",
			code: "descope_roles_without_permissions",
			resourceType: "role",
			message: `${rolesWithoutPermissions.length} Descope roles have no permission objects; runtime AIH scopes and FGA must remain the authority source.`,
			details: {
				roles: rolesWithoutPermissions
					.map((role) => role.name)
					.filter((name): name is string => typeof name === "string"),
			},
		});
	}

	const fgaQueryError = snapshot.fgaQueryError;
	if (fgaQueryError) {
		addIssue({
			severity: "warning",
			code: "fga_relation_audit_unavailable",
			resourceType: "fga_relation",
			resourceId: null,
			resourceName: null,
			message:
				"Descope FGA relation audit could not be completed; stale tedi app assignments may be hidden.",
			details: { error: fgaQueryError },
		});
	}

	for (const relation of snapshot.fgaRelations) {
		if (relation.namespace !== "app" || !relation.resource) continue;
		if (d1AppIds.has(relation.resource)) continue;
		addIssue({
			severity: "warning",
			code: "fga_relation_missing_d1_app",
			resourceType: "fga_relation",
			resourceId: relation.resource,
			resourceName: relation.relationDefinition,
			message: `Descope FGA relation points at app ${relation.resource}, but no D1 app row exists.`,
			details: {
				target: relation.target ?? null,
				relation: relation.relationDefinition,
				namespace: relation.namespace ?? null,
			},
		});
	}

	return report;
}
