import { auditWriteTable } from "../audit-delivery/tables";
import { coreTable } from "../../core-store/client";
import { jsonParameter, jsonRead } from "../../core-store/dialect";
import {
	interactionAuditTime,
	interactionColumns,
	interactionJsonType,
} from "./interaction-store";
import { advancePlatformCronCheckpoint } from "../platform-cron-executions/checkpoints";
import { WorkInteractionConditionSchema } from "@tedix/api-contract/schemas/work-interactions";
import { retireDecisionReviews } from "./decision-review-retirement";
import { and, asc, eq, inArray, type SQLWrapper, sql } from "drizzle-orm";
import { observerFlag } from "../repository-observer";
import type { DbQueryClient } from "../../query-client";
import {
	workItems as d1WorkItems,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import {
	workInteractions as d1WorkInteractions,
	type WorkInteraction,
	type WorkInteractionTargetType,
} from "../../schema/work-interactions";
import { platformCronCheckpoints as d1PlatformCronCheckpoints } from "../../schema/platform-cron-executions";
import { organizations as d1Organizations } from "../../schema/organizations";

export const ciAlertReason = "Failing checks need a decision after diagnosis";

function interactionCondition(row: WorkInteraction) {
	if (row.metadata.resolveWhen !== undefined) return row.metadata.resolveWhen;
	if (typeof row.metadata.blockerWorkItemId === "string")
		return {
			kind: "blocker_resolved",
			workItemId: row.metadata.blockerWorkItemId,
		};
	if (row.kind === "coordination" && row.metadata.reason === ciAlertReason)
		return { kind: "ci_green", workItemId: row.workItemId };
	return undefined;
}

function clearingCondition(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const kind = sql`CASE WHEN ${interactionJsonType(db, workInteractions.metadata, ["resolveWhen"])} IS NOT NULL
		THEN ${jsonRead(db, workInteractions.metadata, ["resolveWhen", "kind"])}
		WHEN ${interactionJsonType(db, workInteractions.metadata, ["blockerWorkItemId"])}='text' THEN 'blocker_resolved'
		WHEN ${workInteractions.kind}='coordination' AND ${jsonRead(db, workInteractions.metadata, ["reason"])}=${ciAlertReason} THEN 'ci_green' END`;
	const workId = sql`CASE WHEN ${interactionJsonType(db, workInteractions.metadata, ["resolveWhen"])} IS NOT NULL
		THEN ${jsonRead(db, workInteractions.metadata, ["resolveWhen", "workItemId"])}
		WHEN ${interactionJsonType(db, workInteractions.metadata, ["blockerWorkItemId"])}='text' THEN ${jsonRead(db, workInteractions.metadata, ["blockerWorkItemId"])}
		ELSE ${workInteractions.workItemId} END`;
	return sql`EXISTS (SELECT 1 FROM ${workItems} cleared_work
		WHERE cleared_work.org_id=${workInteractions.orgId} AND cleared_work.id=${workId}
		AND (
			(${kind}='blocker_resolved' AND cleared_work.disposition='completed')
			OR (${kind}='ci_green'
				AND ${observerFlag(db, { repositoryObserver: sql`cleared_work.repository_observer`, metadata: sql`cleared_work.metadata` })}=1
				AND ${jsonRead(db, sql`cleared_work.metadata`, ["event", "kind"])}='ci_red'
				AND ${interactionJsonType(db, sql`cleared_work.metadata`, ["ciRecoveredAt"])}='text')
		))`;
}

function clearedInteractionStatements(
	db: DbQueryClient,
	row: WorkInteraction,
	note: string,
	now: string,
	fence: string,
) {
	const workItemComments = coreTable(db, d1WorkItemComments);
	const workInteractions = coreTable(db, d1WorkInteractions);
	const auditEvents = auditWriteTable(db);
	const receipt = and(
		eq(workInteractions.orgId, row.orgId),
		eq(workInteractions.id, row.id),
		eq(workInteractions.resolutionFence, fence),
	);
	return [
		db.insert(auditEvents).select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("id"),
					organizationId: sql<string>`${row.orgId}`.as("organizationId"),
					actorId: sql<string>`'tedix'`.as("actorId"),
					actorType: sql<string>`'system'`.as("actorType"),
					action: sql<string>`'work.interaction.condition_cleared'`.as(
						"action",
					),
					resourceType: sql<string>`'work_interaction'`.as("resourceType"),
					resourceId: workInteractions.id,
					metadata:
						sql<string>`${jsonParameter(db, { note, condition: interactionCondition(row) ?? null, fence })}`.as(
							"metadata",
						),
					timestamp: sql<Date>`${interactionAuditTime(db, now)}`.as(
						"timestamp",
					),
				})
				.from(workInteractions)
				.where(receipt),
		),
		...(row.workItemId && row.metadata.schema !== "tedix.decision-capture.v1"
			? [
					db.insert(workItemComments).select(
						db
							.select({
								id: sql<string>`${crypto.randomUUID()}`.as("id"),
								workItemId: workInteractions.workItemId,
								orgId: workInteractions.orgId,
								authorType: sql<string>`'system'`.as("authorType"),
								authorId: sql<string>`'tedix'`.as("authorId"),
								body: sql<string>`${`Closed request: ${row.subject}. ${note}`}`.as(
									"body",
								),
								metadata:
									sql<string>`${jsonParameter(db, { source: "interaction-condition", requestId: row.id, fence })}`.as(
										"metadata",
									),
								createdAt: sql<string>`${now}`.as("createdAt"),
							})
							.from(workInteractions)
							.where(receipt),
					),
				]
			: []),
	];
}

export async function closeClearedInteractions(
	db: DbQueryClient,
	eligible: SQLWrapper,
	now: string,
	note?: string,
	limit = 50,
) {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const rows = await db
		.select(interactionColumns(db))
		.from(workInteractions)
		.where(sql`${eligible}`)
		.orderBy(asc(workInteractions.createdAt), asc(workInteractions.id))
		.limit(limit);
	const closed: WorkInteraction[] = [];
	const statements = [];
	const updateIndexes: number[] = [];
	for (const row of rows) {
		const condition = WorkInteractionConditionSchema.safeParse(
			interactionCondition(row),
		);
		if (!note && !condition.success) continue;
		const fence = crypto.randomUUID();
		updateIndexes.push(statements.length);
		statements.push(
			db
				.update(workInteractions)
				.set({
					status: "cancelled",
					cancelledAt: now,
					resolutionFence: fence,
					version: sql`${workInteractions.version}+1`,
				})
				.where(
					and(
						sql`${eligible}`,
						eq(workInteractions.orgId, row.orgId),
						eq(workInteractions.id, row.id),
						eq(workInteractions.version, row.version),
					),
				)
				.returning(interactionColumns(db)),
			...clearedInteractionStatements(
				db,
				row,
				note ??
					(condition.success && condition.data.kind === "ci_green"
						? "CI checks are green."
						: "The blocker Work is completed."),
				now,
				fence,
			),
		);
	}
	if (!statements.length) return closed;
	const results = await db.batch(
		statements as [(typeof statements)[number], ...typeof statements],
	);
	const originals = new Map<string, string[]>();
	for (const index of updateIndexes) {
		const result = results[index];
		const updated = Array.isArray(result) ? result[0] : undefined;
		if (!updated) continue;
		closed.push(updated);
		const ids = originals.get(updated.orgId) ?? [];
		ids.push(updated.id);
		originals.set(updated.orgId, ids);
	}
	for (const [orgId, originalIds] of originals) {
		await retireDecisionReviews(db, {
			orgId,
			originalIds,
			now,
		});
	}
	return closed;
}

/** Recheck canonical, tenant-scoped facts; never answer on a person's behalf. */
export async function reconcileWorkInteractionConditions(
	db: DbQueryClient,
	p: {
		orgId?: string;
		targetType?: WorkInteractionTargetType;
		targetId?: string;
		now: string;
		limit: number;
	},
): Promise<{ closed: number }> {
	const workInteractions = coreTable(db, d1WorkInteractions);
	const platformCronCheckpoints = coreTable(db, d1PlatformCronCheckpoints);
	const organizations = coreTable(db, d1Organizations);
	const limit = Math.min(50, Math.max(0, p.limit));
	if (!limit) return { closed: 0 };
	if (!p.orgId) {
		const scheduleId = "work-interaction-conditions:v1";
		const [previous] = await db
			.select()
			.from(platformCronCheckpoints)
			.where(eq(platformCronCheckpoints.scheduleId, scheduleId))
			.limit(1);
		if (previous && previous.through >= p.now) return { closed: 0 };
		// Rotate tenant ranges so maintenance never scans global interaction history.
		let orgs = await db
			.select({ id: organizations.id })
			.from(organizations)
			.where(sql`${organizations.id}>${previous?.cursor?.key ?? ""}`)
			.orderBy(asc(organizations.id))
			.limit(10);
		if (!orgs.length && previous?.cursor?.key)
			orgs = await db
				.select({ id: organizations.id })
				.from(organizations)
				.orderBy(asc(organizations.id))
				.limit(10);
		if (!orgs.length) return { closed: 0 };
		let closed = 0;
		let lastOrg = previous?.cursor?.key ?? "";
		for (const org of orgs) {
			if (closed >= limit) break;
			const result = await reconcileWorkInteractionConditions(db, {
				...p,
				orgId: org.id,
				limit: limit - closed,
			});
			closed += result.closed;
			lastOrg = org.id;
		}
		const cursor = {
			changedAt: p.now,
			key: lastOrg,
			tediId: crypto.randomUUID(),
		};
		await advancePlatformCronCheckpoint(db, {
			scheduleId,
			through: p.now,
			cursor,
			mode: "newer",
		});
		return { closed };
	}
	const eligible = and(
		eq(workInteractions.orgId, p.orgId),
		p.targetType ? eq(workInteractions.targetType, p.targetType) : undefined,
		p.targetId ? eq(workInteractions.targetId, p.targetId) : undefined,
		eq(workInteractions.status, "open"),
		inArray(workInteractions.creatorType, ["system", "tedi", "external_agent"]),
		clearingCondition(db),
	);
	const rows = await closeClearedInteractions(
		db,
		eligible!,
		p.now,
		undefined,
		limit,
	);
	return { closed: rows.length };
}
