import { osGadgetExecutions } from "../schema-pg/tables/os-apps";
import { tediObjectives } from "../schema-pg/tables/tedis";
import { workAttempts, workItems } from "../schema-pg/tables/work";
import { osWorkspaces } from "../schema-pg/tables/workspaces";
import {
	and,
	desc,
	eq,
	gte,
	inArray,
	isNotNull,
	isNull,
	or,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";

export async function listUnattendedObjectives(
	db: DbQueryClient,
	orgId: string,
	since: string,
) {
	// Find attended objectives from the recent heartbeat range, then read
	// historical timestamps only for the unattended objectives on the page.
	const attended = db.$with("attended_objectives").as(
		db
			.selectDistinct({ objectiveId: workItems.objectiveId })
			.from(workAttempts)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, workAttempts.orgId),
					eq(workItems.id, workAttempts.workItemId),
				),
			)
			.where(
				and(
					eq(workAttempts.orgId, orgId),
					gte(workAttempts.heartbeatAt, since),
					isNotNull(workItems.objectiveId),
				),
			),
	);
	const page = db.$with("unattended_objectives").as(
		db
			.select({
				id: tediObjectives.id,
				title: tediObjectives.title,
				priority: tediObjectives.priority,
			})
			.from(tediObjectives)
			.leftJoin(attended, eq(attended.objectiveId, tediObjectives.id))
			.where(
				and(
					eq(tediObjectives.orgId, orgId),
					eq(tediObjectives.status, "active"),
					isNull(attended.objectiveId),
				),
			)
			.orderBy(tediObjectives.priority)
			.limit(100),
	);
	const latestHeartbeat = db
		.select({ heartbeatAt: workAttempts.heartbeatAt })
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, orgId),
				eq(workAttempts.workItemId, workItems.id),
			),
		)
		.orderBy(desc(workAttempts.heartbeatAt))
		.limit(1);
	const lastAttentionAt = db
		.select({ at: sql`max((${latestHeartbeat}))` })
		.from(workItems)
		.where(and(eq(workItems.orgId, orgId), eq(workItems.objectiveId, page.id)));
	return db
		.with(attended, page)
		.select({
			id: page.id,
			title: page.title,
			lastAttentionAt: sql<string | null>`(${lastAttentionAt})`.as(
				"objective_last_attention_at",
			),
		})
		.from(page)
		.orderBy(page.priority);
}

export function buildAttentionFactoryLinksStatement(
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
