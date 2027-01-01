import { CallNotApplied } from "./call-failure";
import { PersonalResourceToolBindingSchema } from "@tedix/api-contract/schemas/personal-resource-tool-binding";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { resolveToolAnnotations } from "@tedix/api-contract/schemas/tool-policy-metadata";
import type { DbClient } from "@tedix/db/client";
import { getAppByIdWithToolsForOrganization } from "@tedix/db/queries/app-records";
import { listAppsReferencingConnectionProvider } from "@tedix/db/queries/app-reference-maintenance";
import { listConnectedAccounts } from "@tedix/db/queries/connection-instances";
import { listConnectionProviderNames } from "@tedix/db/queries/connection-providers";
import {
	getOsWorkspaceResource,
	listWorkspaceResourceSummaries,
} from "@tedix/db/queries/durable-sqlite/workspace-resources";
import { listOsWorkspaceProjects } from "@tedix/db/queries/os-workspaces/projects";
import { getOsWorkspace } from "@tedix/db/queries/os-workspaces/workspaces";
import { findWorkspaceConnectionTool } from "@tedix/db/queries/tools/discovery";
import type { ResourceSummary, WorkspaceSnapshot } from "./data-port";
import type { TenantDataPortDeps } from "./data-port-tenant";

interface TenantQueryHost {
	deps: Pick<
		TenantDataPortDeps,
		| "organizationId"
		| "tenant"
		| "core"
		| "actingUserId"
		| "availableConnections"
		| "assertWorkspaceAuthority"
	>;
	scope: Pick<TenantDataPortDeps, "organizationId" | "workspaceId">;
}

async function mapAccountLookups<T, Result>(
	items: T[],
	load: (item: T) => Promise<Result>,
): Promise<Result[]> {
	// Leave room for other I/O within the Worker's connection limit.
	const batchSize = 4;
	const results: Result[] = [];
	for (let offset = 0; offset < items.length; offset += batchSize) {
		results.push(
			...(await Promise.all(items.slice(offset, offset + batchSize).map(load))),
		);
	}
	return results;
}

export async function workspace({
	deps,
	scope,
}: TenantQueryHost): Promise<WorkspaceSnapshot> {
	const row = await getOsWorkspace(deps.core, scope);
	if (!row) throw new CallNotApplied("Workspace not found");
	const projects = await listOsWorkspaceProjects(deps.core, {
		...scope,
		status: "active",
	});
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		organizationId: row.organizationId,
		projectIds: projects.map((project) => project.projectId),
	};
}

export async function listResources({
	deps,
	scope,
}: TenantQueryHost): Promise<ResourceSummary[]> {
	await deps.assertWorkspaceAuthority();
	const rows = await listWorkspaceResourceSummaries(deps.tenant, scope);
	// Workspace files and the like need no account and no lookup.
	const providerIds = rows
		.filter((row) => row.connectionInstanceId || row.kind === "account")
		.map((row) => row.providerId);
	const person = deps.actingUserId ?? undefined;
	const [accounts, names] = providerIds.length
		? await Promise.all([
				listConnectedAccounts(deps.core, {
					organizationId: deps.organizationId,
					...(person ? { userId: person } : {}),
					providerIds,
				}),
				listConnectionProviderNames(deps.core, providerIds),
			])
		: [[], new Map<string, string>()];
	// The same rule a workspace app's read follows: an organization source
	// uses its one shared account; a personal source uses the reader's own
	// account, never its owner's on someone else's behalf.
	const defaults =
		rows.some((row) => row.kind === "account" && !row.connectionInstanceId) &&
		deps.availableConnections
			? await deps.availableConnections()
			: [];
	const connected = (row: (typeof rows)[number]) => {
		if (!row.connectionInstanceId)
			return row.kind === "account"
				? (defaults.find(
						(connection) =>
							connection.providerId === row.providerId &&
							connection.connectionScope ===
								(row.connectionScope === "user"
									? "personal"
									: "organization") &&
							!connection.connectionInstanceId,
					)?.connectedForYou ?? false)
				: null;
		const scope = row.connectionScope;
		const ofProvider = accounts.filter(
			(account) =>
				account.scope === scope && account.providerId === row.providerId,
		);
		if (scope === "user" && !person) return false;
		return scope === "user" && row.personalOwnerUserId !== person
			? ofProvider.length > 0
			: ofProvider.some((account) => account.id === row.connectionInstanceId);
	};
	return rows.map((row) => ({
		id: row.id,
		providerResourceId: row.providerResourceId,
		name: row.name,
		kind: row.kind,
		status: row.status,
		slot: row.slot,
		providerId: row.providerId,
		service: names.get(row.providerId) ?? row.providerId,
		connectionScope:
			row.connectionScope === "user" ? "personal" : "organization",
		connectionInstanceId: row.connectionInstanceId,
		providerAccess: row.providerAccess ?? null,
		connectedForYou: connected(row),
	}));
}

export async function describeAccount(
	{ deps, scope }: TenantQueryHost,
	resourceId: string,
) {
	await deps.assertWorkspaceAuthority();
	const resource = await getOsWorkspaceResource(deps.tenant, {
		...scope,
		resourceId,
	});
	if (resource?.status !== "active")
		throw new CallNotApplied(
			"No active linked source has that ID in this workspace.",
		);
	if (!["user", "tenant"].includes(resource.connectionScope))
		throw new CallNotApplied("This source does not use a connected account.");
	if (
		!resource.connectionInstanceId &&
		(resource.connectionScope !== "tenant" ||
			resource.resourceType !== "account")
	)
		throw new CallNotApplied(
			resource.connectionScope === "tenant"
				? "A workspace editor needs to link this source to an organization account in Connections."
				: "The account owner needs to link their connected account in this workspace's Connections.",
		);
	if (resource.providerAccess?.canRead === false)
		throw new CallNotApplied("This workspace source does not permit reads.");
	const { organizationId } = deps;
	const core = deps.core as DbClient;
	const { providerId, connectionInstanceId, connectionScope } = resource;
	const route = {
		organizationId,
		providerId,
		connectionInstanceId,
		connectionScope,
	};
	const candidates = await listAppsReferencingConnectionProvider(
		core,
		providerId,
		{
			organizationId,
		},
	);
	const scopes = new Set<string>(JSON.parse(resource.requiredScopes));
	const surfaces = await mapAccountLookups(
		candidates.filter(
			(candidate) => candidate.connectionProviderId === providerId,
		),
		(candidate) =>
			getAppByIdWithToolsForOrganization(core, candidate.id, organizationId),
	);
	const tools: Array<{
		name: string;
		inputSchema: unknown;
		resourcePaths: string[][];
	}> = [];
	const writeTools: typeof tools = [];
	const eligibleTools: Array<{
		appId: string;
		writing: boolean;
		tool: (typeof tools)[number];
	}> = [];
	for (const surface of surfaces) {
		const routing = surface?.app.metadata?.mcpConfig;
		if (
			!surface ||
			routing?.connectionProviderId !== providerId ||
			(routing.connectionInstanceId ?? null) !== connectionInstanceId ||
			routing.connectionScope !== connectionScope
		)
			continue;
		for (const tool of surface.tools) {
			const config = tool.config as ToolConfig | null;
			const auth = config?.auth;
			const annotations = resolveToolAnnotations(tool);
			const standing =
				connectionScope === "tenant" &&
				resource.resourceType === "account" &&
				resource.providerAccess?.canWrite !== false &&
				Boolean(config?.workspaceStandingAction);
			const writing =
				config?.connectionReadOnly === false &&
				annotations?.readOnlyHint === false &&
				(standing ||
					(connectionInstanceId !== null &&
						resource.providerAccess?.canWrite === true));
			const binding = PersonalResourceToolBindingSchema.safeParse(
				config?.personalResourceBinding,
			);
			if (
				!tool.enabled ||
				!["external", "mcp"].includes(config?.transport ?? "") ||
				(!writing &&
					(config?.connectionReadOnly !== true ||
						annotations?.readOnlyHint !== true)) ||
				annotations.destructiveHint === true ||
				auth?.type !== "connection" ||
				auth.connectionId !== providerId ||
				new Set(auth.scopes ?? []).size !== scopes.size ||
				!(auth.scopes ?? []).every((scope) => scopes.has(scope)) ||
				(!(standing && writing) &&
					(!binding.success ||
						binding.data.resourceType !== resource.resourceType ||
						binding.data.operation !== (writing ? "write" : "read") ||
						(!("paths" in binding.data) &&
							(writing ||
								resource.resourceType !== "account" ||
								connectionScope !== "tenant"))))
			)
				continue;
			eligibleTools.push({
				appId: surface.app.id,
				writing,
				tool: {
					name: tool.toolId,
					inputSchema: tool.inputSchema,
					resourcePaths:
						binding.success && "paths" in binding.data
							? binding.data.paths
							: [],
				},
			});
		}
	}
	const resolvedTools = await mapAccountLookups(
		eligibleTools,
		async (entry) => {
			const resolved = await findWorkspaceConnectionTool(core, {
				...route,
				toolName: entry.tool.name,
			});
			return resolved?.appId === entry.appId ? entry : null;
		},
	);
	for (const entry of resolvedTools) {
		if (entry) (entry.writing ? writeTools : tools).push(entry.tool);
	}
	return {
		providerResourceId: resource.providerResourceId,
		tools,
		writeTools,
	};
}
