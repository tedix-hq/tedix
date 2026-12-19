import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonParameter } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { auditWriteTable } from "../audit-delivery/tables";
import { interactionAuditTime } from "./interaction-store";

/** Expire only the checked version; keep its facts and history without recording an answer. */
export async function retireDecisionSourceCard(
	db: DbQueryClient,
	p: {
		orgId: string;
		id: string;
		targetId: string;
		version: number;
		now: string;
	},
) {
	const auditEvents = auditWriteTable(db);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const fence = crypto.randomUUID();
	const [retired] = await db.batch([
		db
			.update(workInteractions)
			.set({
				status: "expired",
				expiredAt: p.now,
				resolutionFence: fence,
				version: sql`${workInteractions.version}+1`,
			})
			.where(
				and(
					eq(workInteractions.orgId, p.orgId),
					eq(workInteractions.id, p.id),
					eq(workInteractions.version, p.version),
					eq(workInteractions.status, "open"),
					eq(workInteractions.targetType, "user"),
					eq(workInteractions.targetId, p.targetId),
				),
			)
			.returning({ id: workInteractions.id }),
		db.insert(auditEvents).select(
			db
				.select({
					id: sql<string>`${fence}`.as("id"),
					organizationId: workInteractions.orgId,
					actorId: sql<string>`'tedix'`.as("actor_id"),
					actorType: sql<string>`'service'`.as("actor_type"),
					action: sql<string>`'decision.sources.expired'`.as("action"),
					resourceType: sql<string>`'work_interaction'`.as("resource_type"),
					resourceId: workInteractions.id,
					metadata:
						sql<string>`${jsonParameter(db, { reason: "decision_sources_changed", at: p.now })}`.as(
							"metadata",
						),
					timestamp: sql<number>`${interactionAuditTime(db, p.now)}`.as(
						"timestamp",
					),
				})
				.from(workInteractions)
				.where(
					and(
						eq(workInteractions.orgId, p.orgId),
						eq(workInteractions.id, p.id),
						eq(workInteractions.resolutionFence, fence),
					),
				),
		),
	]);
	return retired;
}
