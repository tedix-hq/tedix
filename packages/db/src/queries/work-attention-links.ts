import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import { and, desc, eq, gte, inArray, or, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { osGadgetExecutions as d1OsGadgetExecutions } from "../schema/os-gadget-executions";
import { osWorkspaces as d1OsWorkspaces } from "../schema/os-workspaces";
import { tediObjectives as d1TediObjectives } from "../schema/tedi-objectives";
import { workItems as d1WorkItems } from "../schema/work-items";

export async function listUnattendedObjectives(
	db: DbQueryClient,
	orgId: string,
	since: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	const tediObjectives = coreTable(db, d1TediObjectives);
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
		.having(
			coreStore(db) === "d1"
				? sql`objective_last_attention_at is null or objective_last_attention_at < ${since}`
				: sql`${lastAttentionAt} is null or ${lastAttentionAt} < ${since}`,
		)
		.orderBy(tediObjectives.priority)
		.limit(100);
}

export async function readAttentionFactoryLinks(
	db: DbQueryClient,
	organizationId: string,
	descopeUserId: string,
	since: string,
) {
	const osGadgetExecutions = coreTable(db, d1OsGadgetExecutions);
	const osWorkspaces = coreTable(db, d1OsWorkspaces);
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
