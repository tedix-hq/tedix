import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { organizations } from "../schema-pg/tables/access";
import { policyPacks, userConfigs } from "../schema-pg/tables/organizations";
import {
	runtimeProfiles,
	workspaceTemplateSets,
	tedis,
} from "../schema-pg/tables/tedis";
import {
	projects,
	workAgentSessions,
	workItemSources,
	workItems,
} from "../schema-pg/tables/work";
import {
	osWorkspaces,
	osWorkspaceProjects,
} from "../schema-pg/tables/workspaces";
import type { DbQueryClient } from "../query-client";
import {
	countLabel,
	OPEN_WORK_DISPOSITIONS,
} from "../utils/row-dependent-helpers";
import { readFactoryBinding } from "./factories/binding";
import type { RowDependent } from "./row-dependents";
import { osWorkspaceDisplayName } from "./os-workspaces/display-name";

export async function listProjectDependents(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
): Promise<RowDependent[]> {
	const [
		openWork,
		projectRow,
		linkedWorkspaces,
		agentSessions,
		filingConfigs,
		organization,
		sources,
	] = await db.batch([
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(workItems)
			.where(
				and(
					eq(workItems.orgId, orgId),
					eq(workItems.projectId, projectId),
					inArray(workItems.disposition, [...OPEN_WORK_DISPOSITIONS]),
				),
			),
		db
			.select({
				id: projects.id,
				name: projects.name,
				metadata: projects.metadata,
			})
			.from(projects)
			.where(and(eq(projects.orgId, orgId), eq(projects.id, projectId)))
			.limit(1),
		db
			.select({
				workspaceId: osWorkspaces.id,
				workspaceName: osWorkspaces.name,
			})
			.from(osWorkspaceProjects)
			.innerJoin(
				osWorkspaces,
				and(
					eq(osWorkspaces.organizationId, osWorkspaceProjects.organizationId),
					eq(osWorkspaces.id, osWorkspaceProjects.workspaceId),
					eq(osWorkspaces.status, "active"),
				),
			)
			.where(
				and(
					eq(osWorkspaceProjects.organizationId, orgId),
					eq(osWorkspaceProjects.projectId, projectId),
					eq(osWorkspaceProjects.status, "active"),
				),
			),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(workAgentSessions)
			.where(
				and(
					eq(workAgentSessions.organizationId, orgId),
					eq(workAgentSessions.projectId, projectId),
				),
			),
		db
			.select({ userId: userConfigs.userId, value: userConfigs.value })
			.from(userConfigs)
			.where(
				and(
					eq(userConfigs.namespace, `organization:${orgId}`),
					eq(userConfigs.key, "request-auto-filing"),
				),
			),
		db
			.select({ metadata: organizations.metadata })
			.from(organizations)
			.where(eq(organizations.id, orgId))
			.limit(1),
		db
			.select({ count: sql<number>`count(*)`.mapWith(Number) })
			.from(workItemSources)
			.where(
				and(
					eq(workItemSources.orgId, orgId),
					eq(workItemSources.projectId, projectId),
					ne(workItemSources.state, "tombstoned"),
				),
			),
	]);

	const dependents: RowDependent[] = [];
	const open = openWork[0]?.count ?? 0;
	if (open > 0)
		dependents.push({
			key: "work:open",
			kind: "work_item",
			label: `Has ${countLabel(open, "open Work Item")}`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const project = projectRow[0];
	const factory = project ? readFactoryBinding(project.metadata) : null;
	if (project && factory)
		dependents.push({
			key: `factory:${project.id}`,
			kind: "factory",
			label: `Runs the factory "${factory.name}" on its schedule`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	for (const row of linkedWorkspaces)
		dependents.push({
			key: `workspace:${row.workspaceId}`,
			kind: "workspace",
			label: `Linked to the Workspace "${osWorkspaceDisplayName(row.workspaceName)}"`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	const sessions = agentSessions[0]?.count ?? 0;
	if (sessions > 0)
		dependents.push({
			key: "sessions:bound",
			kind: "session",
			label: `Has ${countLabel(sessions, "agent session")} bound to it`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	const filingMembers = filingConfigs.filter(
		(row) => row.value.intakeProjectId === projectId,
	).length;
	if (filingMembers > 0)
		dependents.push({
			key: "filing:intake",
			kind: "organization",
			label: `${countLabel(filingMembers, "member", "members")} file requests into it automatically`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	const metadata = organization[0]?.metadata;
	for (const binding of metadata?.sessionProjectBindings ?? []) {
		if (binding.projectId !== projectId) continue;
		dependents.push({
			key: `session-binding:${binding.prefix}`,
			kind: "organization",
			label: `Session prefix "${binding.prefix}" files into it`,
			lastSeenAt: null,
			blocksArchive: true,
		});
	}
	if (metadata?.workStewardship?.projectStewards?.[projectId])
		dependents.push({
			key: "stewardship:project",
			kind: "organization",
			label: "Work stewardship names a steward for this project",
			lastSeenAt: null,
			blocksArchive: false,
		});
	const sourceCount = sources[0]?.count ?? 0;
	if (sourceCount > 0)
		dependents.push({
			key: "sources:attached",
			kind: "source",
			label: `Has ${countLabel(sourceCount, "attached source")}`,
			lastSeenAt: null,
			blocksArchive: false,
		});
	return dependents;
}

type ControlPlaneRevisionTable =
	| typeof policyPacks
	| typeof runtimeProfiles
	| typeof workspaceTemplateSets;

/**
 * Control-plane definitions are immutable revision families keyed by
 * `(scope, slug, organizationId)`; archiving any revision archives the
 * family, so a tedi bound to ANY revision counts as a dependent.
 */
async function listControlPlaneFamilyDependents(
	db: DbQueryClient,
	table: ControlPlaneRevisionTable,
	binding: "policyPackId" | "runtimeProfileId" | "workspaceTemplateSetId",
	noun: string,
	revisionId: string,
): Promise<RowDependent[]> {
	const bindingColumn =
		binding === "policyPackId"
			? tedis.policyPackId
			: binding === "runtimeProfileId"
				? tedis.runtimeProfileId
				: tedis.workspaceTemplateSetId;
	const [source] = await db
		.select({
			scope: table.scope,
			slug: table.slug,
			organizationId: table.organizationId,
		})
		.from(table)
		.where(eq(table.id, revisionId))
		.limit(1);
	if (!source) return [];
	const users = await db
		.select({
			tediId: tedis.id,
			tediName: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`,
			organizationName: organizations.name,
		})
		.from(tedis)
		.innerJoin(organizations, eq(organizations.id, tedis.organizationId))
		.innerJoin(table, eq(table.id, bindingColumn))
		.where(
			and(
				eq(table.scope, source.scope),
				eq(table.slug, source.slug),
				source.organizationId === null
					? isNull(table.organizationId)
					: eq(table.organizationId, source.organizationId),
				isNull(tedis.retiredAt),
			),
		);
	return users.map((row) => ({
		key: `tedi:${row.tediId}`,
		kind: "tedi" as const,
		label: `Pinned to this ${noun} by the tedi "${row.tediName}" in ${row.organizationName}`,
		lastSeenAt: null,
		blocksArchive: true,
	}));
}

export function listPolicyPackDependents(
	db: DbQueryClient,
	packId: string,
): Promise<RowDependent[]> {
	return listControlPlaneFamilyDependents(
		db,
		policyPacks,
		"policyPackId",
		"policy pack",
		packId,
	);
}

export function listRuntimeProfileDependents(
	db: DbQueryClient,
	profileId: string,
): Promise<RowDependent[]> {
	return listControlPlaneFamilyDependents(
		db,
		runtimeProfiles,
		"runtimeProfileId",
		"runtime profile",
		profileId,
	);
}

export function listWorkspaceTemplateSetDependents(
	db: DbQueryClient,
	templateSetId: string,
): Promise<RowDependent[]> {
	return listControlPlaneFamilyDependents(
		db,
		workspaceTemplateSets,
		"workspaceTemplateSetId",
		"workspace template set",
		templateSetId,
	);
}
