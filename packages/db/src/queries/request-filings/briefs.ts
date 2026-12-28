import { and, desc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { AgentSessionRequestOwner } from "../agent-session-requests";
import { tediObjectives } from "../../schema-pg/tables/tedis";
import { workItems } from "../../schema-pg/tables/work";
import {
	osWorkspaceProjects,
	osWorkspaces,
} from "../../schema-pg/tables/workspaces";

export async function filingWorkspaceBriefs(
	db: DbQueryClient,
	owner: AgentSessionRequestOwner & { learningOwnerId?: string },
) {
	return db
		.select({
			id: osWorkspaces.id,
			name: osWorkspaces.name,
			description: osWorkspaces.description,
			projectId: osWorkspaceProjects.projectId,
		})
		.from(osWorkspaces)
		.leftJoin(
			osWorkspaceProjects,
			and(
				eq(osWorkspaceProjects.organizationId, owner.organizationId),
				eq(osWorkspaceProjects.workspaceId, osWorkspaces.id),
				eq(osWorkspaceProjects.status, "active"),
			),
		)
		.where(
			and(
				eq(osWorkspaces.organizationId, owner.organizationId),
				eq(osWorkspaces.status, "active"),
				sql`(${osWorkspaces.visibility} = 'org' or ${osWorkspaces.ownerUserId} = ${owner.userId} or ${osWorkspaces.ownerUserId} = ${owner.learningOwnerId ?? owner.userId})`,
			),
		)
		.limit(200);
}

export async function filingRecentWork(db: DbQueryClient, orgId: string) {
	return db
		.select({
			id: workItems.id,
			title: workItems.title,
			projectId: workItems.projectId,
			objectiveId: workItems.objectiveId,
		})
		.from(workItems)
		.where(eq(workItems.orgId, orgId))
		.orderBy(desc(workItems.createdAt))
		.limit(100);
}

export async function filingObjectiveBriefs(db: DbQueryClient, orgId: string) {
	return db
		.select({
			id: tediObjectives.id,
			title: tediObjectives.title,
			description: tediObjectives.description,
		})
		.from(tediObjectives)
		.where(
			and(eq(tediObjectives.orgId, orgId), eq(tediObjectives.status, "active")),
		)
		.limit(200);
}
