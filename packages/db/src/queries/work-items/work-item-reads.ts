import { isMemberSubject } from "../member-subject";
import { workspaceOnlyOpenableBy } from "@tedix/api-contract/utils/os-collaborator-graph";
import { anyIds } from "../../core-store/pg-sql";
import { organizationMembers } from "../../schema-pg/tables/access";
import { workItems } from "../../schema-pg/tables/work";
import {
	osWorkspaceAccessEdges,
	osWorkspaceProjects,
	osWorkspaceShareLinks,
	osWorkspaces,
} from "../../schema-pg/tables/workspaces";
import type { DbQueryClient } from "../../query-client";
import { selectedStoredColumns } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { and, eq } from "drizzle-orm";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";

export async function getWorkItemById(
	db: DbQueryClient,
	workItemId: string,
	orgId?: string,
): Promise<WorkItem | null> {
	const storeWorkItems = workItems;
	const row =
		(
			await db
				.select(selectedStoredColumns(workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.id, workItemId),
						orgId ? eq(storeWorkItems.orgId, orgId) : undefined,
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}

export async function getWorkItemsByIds(
	db: DbQueryClient,
	params: { orgId: string; ids: string[] },
): Promise<WorkItem[]> {
	const storeWorkItems = workItems;
	if (!params.ids.length) return [];
	const rows = await db
		.select(selectedStoredColumns(workItems, workItemStoredColumns))
		.from(storeWorkItems)
		.where(
			and(
				eq(storeWorkItems.orgId, params.orgId),
				anyIds(storeWorkItems.id, params.ids),
			),
		);
	return rows.map(normalizeWorkItemRow);
}

/**
 * Which of these Work Items the organization has, and whether each belongs to
 * a project that is active in the workspace. Unknown items are left out.
 * `privateToUser` says whether the workspace is active and only this active
 * member can open it. One batch, so a chat waits for a single round trip.
 */
export async function readWorkspaceWorkReach(
	db: DbQueryClient,
	scope: { organizationId: string; workspaceId: string },
	userId: string,
	ids: string[],
): Promise<{
	work: { id: string; inWorkspaceProject: boolean }[];
	privateToUser: boolean;
}> {
	const { organizationId, workspaceId } = scope;
	const [rows, [workspace], edges, links, [member]] = await db.batch([
		db
			.select({
				id: workItems.id,
				workspaceProjectId: osWorkspaceProjects.projectId,
			})
			.from(workItems)
			.leftJoin(
				osWorkspaceProjects,
				and(
					eq(osWorkspaceProjects.organizationId, workItems.orgId),
					eq(osWorkspaceProjects.projectId, workItems.projectId),
					eq(osWorkspaceProjects.workspaceId, workspaceId),
					eq(osWorkspaceProjects.status, "active"),
				),
			)
			.where(
				and(eq(workItems.orgId, organizationId), anyIds(workItems.id, ids)),
			),
		db
			.select({
				status: osWorkspaces.status,
				visibility: osWorkspaces.visibility,
				ownerUserId: osWorkspaces.ownerUserId,
			})
			.from(osWorkspaces)
			.where(
				and(
					eq(osWorkspaces.organizationId, organizationId),
					eq(osWorkspaces.id, workspaceId),
				),
			)
			.limit(1),
		db
			.select({ targetUserId: osWorkspaceAccessEdges.targetUserId })
			.from(osWorkspaceAccessEdges)
			.where(
				and(
					eq(osWorkspaceAccessEdges.organizationId, organizationId),
					eq(osWorkspaceAccessEdges.workspaceId, workspaceId),
				),
			),
		db
			.select({ revokedAt: osWorkspaceShareLinks.revokedAt })
			.from(osWorkspaceShareLinks)
			.where(
				and(
					eq(osWorkspaceShareLinks.organizationId, organizationId),
					eq(osWorkspaceShareLinks.workspaceId, workspaceId),
				),
			),
		db
			.select({ status: organizationMembers.status })
			.from(organizationMembers)
			.where(
				and(
					eq(organizationMembers.organizationId, organizationId),
					isMemberSubject(organizationMembers.userId, userId),
				),
			)
			.limit(1),
	]);
	return {
		work: rows.map((row) => ({
			id: row.id,
			inWorkspaceProject: row.workspaceProjectId !== null,
		})),
		privateToUser:
			member?.status === "active" &&
			workspace?.status === "active" &&
			workspaceOnlyOpenableBy({ userId, workspace, edges, links }),
	};
}

/** Resolve the idempotency key used by Home and other durable producers. */
export async function getWorkItemBySourceIntentId(
	db: DbQueryClient,
	params: { orgId: string; sourceIntentId: string },
): Promise<WorkItem | null> {
	const storeWorkItems = workItems;
	const row =
		(
			await db
				.select(selectedStoredColumns(workItems, workItemStoredColumns))
				.from(storeWorkItems)
				.where(
					and(
						eq(storeWorkItems.orgId, params.orgId),
						eq(storeWorkItems.sourceIntentId, params.sourceIntentId),
					),
				)
				.limit(1)
		)[0] ?? null;
	return row ? normalizeWorkItemRow(row) : null;
}
