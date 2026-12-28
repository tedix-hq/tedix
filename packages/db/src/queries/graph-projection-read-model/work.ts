import { and, asc, eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import {
	projects,
	workItemSources,
	workItems,
} from "../../schema-pg/tables/work";

import { after, type PageInput } from "./shared";

// These queries feed the repair sweep for Project, WorkItem, and WorkItemSource nodes.
export async function listProjectionProjects(db: DbClient, input: PageInput) {
	return db
		.select({
			id: projects.id,
			organizationId: projects.orgId,
			key: projects.key,
			name: projects.name,
			status: projects.status,
			leadTediId: projects.leadTediId,
			objectiveId: projects.objectiveId,
			createdAt: projects.createdAt,
			updatedAt: projects.updatedAt,
		})
		.from(projects)
		.where(
			and(
				eq(projects.orgId, input.organizationId),
				after(projects.id, input.afterId),
			),
		)
		.orderBy(asc(projects.id))
		.limit(input.limit);
}

export async function listProjectionWorkItems(db: DbClient, input: PageInput) {
	return db
		.select({
			id: workItems.id,
			organizationId: workItems.orgId,
			title: workItems.title,
			workKind: workItems.workKind,
			disposition: workItems.disposition,
			priority: workItems.priority,
			projectId: workItems.projectId,
			parentWorkItemId: workItems.parentWorkItemId,
			assigneeTediId: workItems.accountableOwnerId,
			objectiveId: workItems.objectiveId,
			createdAt: workItems.createdAt,
			updatedAt: workItems.updatedAt,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, input.organizationId),
				after(workItems.id, input.afterId),
			),
		)
		.orderBy(asc(workItems.id))
		.limit(input.limit);
}

export async function listProjectionWorkItemSources(
	db: DbClient,
	input: PageInput,
) {
	return db
		.select({
			id: workItemSources.id,
			organizationId: workItemSources.orgId,
			provider: workItemSources.provider,
			externalId: workItemSources.externalId,
			kind: workItemSources.kind,
			state: workItemSources.state,
			title: workItemSources.title,
			externalUrl: workItemSources.externalUrl,
			projectId: workItemSources.projectId,
			workItemId: workItemSources.workItemId,
			createdAt: workItemSources.createdAt,
			updatedAt: workItemSources.updatedAt,
		})
		.from(workItemSources)
		.where(
			and(
				eq(workItemSources.orgId, input.organizationId),
				after(workItemSources.id, input.afterId),
			),
		)
		.orderBy(asc(workItemSources.id))
		.limit(input.limit);
}
