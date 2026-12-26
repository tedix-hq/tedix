import { and, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { AgentSessionRequestOwner } from "../agent-session-requests";
import { metadataFlag } from "./filing-sql";
import {
	osWorkspaces,
	projects,
	workspaceOutputIndex,
} from "../../schema-pg/core";

export async function emptyAutoCreatedProjects(
	db: DbQueryClient,
	orgId: string,
	now: string,
) {
	return buildEmptyAutoCreatedProjectsStatement(db, orgId, now);
}

export function buildEmptyAutoCreatedProjectsStatement(
	db: DbQueryClient,
	orgId: string,
	now: string,
) {
	const cutoff = new Date(Date.parse(now) - 14 * 86400000).toISOString();
	return db
		.select({ id: projects.id, name: projects.name })
		.from(projects)
		.where(
			and(
				eq(projects.orgId, orgId),
				eq(projects.status, "active"),
				metadataFlag(projects.metadata, "autoCreated"),
				sql`${projects.createdAt} <= ${cutoff}`,
				sql`not exists (select 1 from agent_session_requests r where r.organization_id = ${orgId} and r.project_id = ${projects.id} and r.status not in ('done', 'cancelled'))`,
				sql`not exists (select 1 from work_items w where w.org_id = ${orgId} and w.project_id = ${projects.id} and w.disposition not in ('completed', 'cancelled'))`,
				sql`not exists (select 1 from os_workspace_projects p where p.organization_id = ${orgId} and p.project_id = ${projects.id} and p.status = 'active')`,
			),
		)
		.limit(100);
}

export async function emptyAutoCreatedWorkspaces(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	now: string,
) {
	return buildEmptyAutoCreatedWorkspacesStatement(db, owner, now);
}

export function buildEmptyAutoCreatedWorkspacesStatement(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
	now: string,
) {
	const cutoff = new Date(Date.parse(now) - 14 * 86400000).toISOString();
	return db
		.select({ id: osWorkspaces.id, name: osWorkspaces.name })
		.from(osWorkspaces)
		.where(
			and(
				eq(osWorkspaces.organizationId, owner.organizationId),
				eq(osWorkspaces.status, "active"),
				eq(osWorkspaces.createdByKind, "service"),
				eq(osWorkspaces.createdById, "request-auto-filer"),
				eq(osWorkspaces.ownerUserId, owner.learningOwnerId ?? owner.userId),
				sql`${osWorkspaces.createdAt} <= ${cutoff}`,
				sql`not exists (select 1 from ${workspaceOutputIndex} where ${workspaceOutputIndex.organizationId} = ${owner.organizationId} and ${workspaceOutputIndex.workspaceId} = ${osWorkspaces.id})`,
				sql`not exists (select 1 from os_gadgets g where g.organization_id = ${owner.organizationId} and g.workspace_id = ${osWorkspaces.id})`,
				sql`not exists (select 1 from os_workspace_resources r where r.organization_id = ${owner.organizationId} and r.workspace_id = ${osWorkspaces.id} and r.status = 'active')`,
				sql`not exists (select 1 from os_workspace_projects p join work_items w on w.org_id = p.organization_id and w.project_id = p.project_id where p.organization_id = ${owner.organizationId} and p.workspace_id = ${osWorkspaces.id} and p.status = 'active' and w.disposition not in ('completed', 'cancelled'))`,
				sql`not exists (select 1 from os_workspace_projects p join agent_session_requests r on r.organization_id = p.organization_id and r.project_id = p.project_id where p.organization_id = ${owner.organizationId} and p.workspace_id = ${osWorkspaces.id} and p.status = 'active' and r.status not in ('done', 'cancelled'))`,
			),
		)
		.limit(100);
}
