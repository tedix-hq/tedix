import {
	osGadgetExecutions,
	osWorkspaces,
	tediObjectives,
	workItems,
} from "../schema-pg/core";
import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

export async function listUnattendedObjectives(
	db: DbQueryClient,
	orgId: string,
	since: string,
) {
	// Seek one heartbeat per linked Work Item, regardless of its Attempt history.
	const lastAttentionAt = sql<
		string | null
	>`max((select a.heartbeat_at from work_attempts a where a.org_id = ${orgId} and a.work_item_id = ${workItems.id} order by a.heartbeat_at desc limit 1))`;
	return db
		.select({
			id: tediObjectives.id,
			title: tediObjectives.title,
			lastAttentionAt: lastAttentionAt.as("objective_last_attention_at"),
		})
		.from(tediObjectives)
		.leftJoin(
			workItems,
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.objectiveId, tediObjectives.id),
			),
		)
		.where(
			and(eq(tediObjectives.orgId, orgId), eq(tediObjectives.status, "active")),
		)
		.groupBy(tediObjectives.id)
		.having(sql`${lastAttentionAt} is null or ${lastAttentionAt} < ${since}`)
		.orderBy(tediObjectives.priority)
		.limit(100);
}

export async function readAttentionFactoryLinks(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
	since: string,
) {
	return db
		.select({
			runId: osGadgetExecutions.runId,
			workspaceId: osGadgetExecutions.workspaceId,
			factoryName: osWorkspaces.name,
		})
		.from(osGadgetExecutions)
		.innerJoin(
			osWorkspaces,
			and(
				eq(osWorkspaces.organizationId, organizationId),
				eq(osWorkspaces.id, osGadgetExecutions.workspaceId),
			),
		)
		.where(
			and(
				eq(osGadgetExecutions.organizationId, organizationId),
				or(
					gte(osGadgetExecutions.createdAt, since),
					inArray(osGadgetExecutions.status, [
						"running",
						"queued",
						"awaiting_approval",
						"paused",
					]),
				),
				or(
					eq(osWorkspaces.visibility, "org"),
					eq(osWorkspaces.ownerUserId, descopeUserId),
				),
			),
		)
		.orderBy(desc(osGadgetExecutions.createdAt))
		.limit(500);
}
