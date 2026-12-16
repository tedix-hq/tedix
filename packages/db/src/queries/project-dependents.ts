import { and, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import {
	policyPacks as d1PolicyPacks,
	runtimeProfiles as d1RuntimeProfiles,
	workspaceTemplateSets as d1WorkspaceTemplateSets,
} from "../schema/control-plane";
import { organizations as d1Organizations } from "../schema/organizations";
import {
	osWorkspaces as d1OsWorkspaces,
	osWorkspaceProjects as d1OsWorkspaceProjects,
} from "../schema/os-workspaces";
import { projects as d1Projects } from "../schema/projects";
import { tedis as d1Tedis } from "../schema/tedis";
import { userConfigs as d1UserConfigs } from "../schema/user-configs";
import { workAgentSessions as d1WorkAgentSessions } from "../schema/work-agent-sessions";
import { workItemSources as d1WorkItemSources } from "../schema/work-item-sources";
import { workItems as d1WorkItems } from "../schema/work-items";
import { chunkForBoundParams } from "../utils/batch";
import {
	countLabel,
	OPEN_WORK_DISPOSITIONS,
} from "../utils/row-dependent-helpers";
import { readFactoryBinding } from "./factories/binding";
import type { RowDependent } from "./row-dependents";

export async function listProjectDependents(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
): Promise<RowDependent[]> {
	const workItems = coreTable(db, d1WorkItems);
	const projects = coreTable(db, d1Projects);
	const osWorkspaceProjects = coreTable(db, d1OsWorkspaceProjects);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
	const workAgentSessions = coreTable(db, d1WorkAgentSessions);
	const userConfigs = coreTable(db, d1UserConfigs);
	const organizations = coreTable(db, d1Organizations);
	const workItemSources = coreTable(db, d1WorkItemSources);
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
			label: `Linked to the Workspace "${row.workspaceName}"`,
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
	| typeof d1PolicyPacks
	| typeof d1RuntimeProfiles
	| typeof d1WorkspaceTemplateSets;

/**
 * Control-plane definitions are immutable revision families keyed by
 * `(scope, slug, organizationId)`; archiving any revision archives the
 * family, so a tedi bound to ANY revision counts as a dependent.
 */
async function listControlPlaneFamilyDependents(
	db: DbQueryClient,
	revisionTable: ControlPlaneRevisionTable,
	binding: "policyPackId" | "runtimeProfileId" | "workspaceTemplateSetId",
	noun: string,
	revisionId: string,
): Promise<RowDependent[]> {
	const table = coreTable(db, revisionTable);
	const tedis = coreTable(db, d1Tedis);
	const organizations = coreTable(db, d1Organizations);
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
	const family = await db
		.select({ id: table.id })
		.from(table)
		.where(
			and(
				eq(table.scope, source.scope),
				eq(table.slug, source.slug),
				source.organizationId === null
					? isNull(table.organizationId)
					: eq(table.organizationId, source.organizationId),
			),
		);
	const revisionIds = family.map((row) => row.id);
	if (revisionIds.length === 0) return [];
	const users = (
		await Promise.all(
			chunkForBoundParams(revisionIds, 50).map((chunk) =>
				db
					.select({
						tediId: tedis.id,
						tediName: sql<string>`coalesce(${tedis.displayName}, ${tedis.name})`,
						organizationName: organizations.name,
					})
					.from(tedis)
					.innerJoin(organizations, eq(organizations.id, tedis.organizationId))
					.where(
						and(
							// bound-params: chunked by chunkForBoundParams
							inArray(bindingColumn, chunk),
							isNull(tedis.retiredAt),
						),
					),
			),
		)
	).flat();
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
		d1PolicyPacks,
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
		d1RuntimeProfiles,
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
		d1WorkspaceTemplateSets,
		"workspaceTemplateSetId",
		"workspace template set",
		templateSetId,
	);
}
