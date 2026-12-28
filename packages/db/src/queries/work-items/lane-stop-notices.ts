import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import { jsonParameter, jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { externalAgentPrincipals } from "../../schema-pg/tables/external-agents";
import { platformCronCheckpoints } from "../../schema-pg/tables/platform";
import { tedis } from "../../schema-pg/tables/tedis";
import {
	workAttempts,
	workEvents,
	workItems,
} from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { advancePlatformCronCheckpoint } from "../platform-cron-executions/checkpoints";
import {
	laneLatestTaskFailure,
	laneTaskFailureHold,
	workAttemptLimitAvailable,
} from "./attempt-limit";

/** Stopped-lane events at or below this sequence were examined by an earlier tick. */
const STOPPED_LANE_CHECKPOINT = "stopped-lane-notices";

/** Events one call notifies at most; the rest wait for the next call. */
const STOPPED_LANE_NOTICES_PER_CALL = 100;

/**
 * Retry notifications from the ledger even if a previous tick died after commit.
 *
 * A stopped-lane event is due a notice when it is written or never, unless
 * something outside the lane changes later: its agent is reactivated or its
 * Work is reopened. So a call examines
 * the events written since the last call that finished, which a checkpoint
 * remembers, and a call with `wholeLedger` examines every event ever written,
 * as each call used to. The checkpoint moves only after the notices of a call
 * are written; a call that dies examines the same events again.
 *
 * Without `wholeLedger`, an event that becomes due only through one of those
 * later changes is noticed by the next whole-ledger call instead of the next
 * call. Which events are noticed, and what a notice says, does not change.
 */
export async function notifyStoppedLanes(
	db: DbQueryClient,
	now: string,
	options: { wholeLedger?: boolean } = {},
) {
	const stoppedLaneEvent = sql`${workEvents.eventType} IN ('lane.stale', 'attempt.expired')`;
	let examinedThrough = 0;
	if (!options.wholeLedger) {
		const [checkpoint] = await db
			.select({ through: platformCronCheckpoints.through })
			.from(platformCronCheckpoints)
			.where(eq(platformCronCheckpoints.scheduleId, STOPPED_LANE_CHECKPOINT))
			.limit(1);
		const through = Number(checkpoint?.through);
		if (Number.isSafeInteger(through) && through > 0) examinedThrough = through;
	}
	// Read before the events: one written while this call runs has a higher
	// sequence and is left for the next call.
	const [newest] = await db
		.select({ sequence: workEvents.sequence })
		.from(workEvents)
		.where(stoppedLaneEvent)
		.orderBy(desc(workEvents.sequence))
		.limit(1);
	if (!newest || newest.sequence <= examinedThrough) return 0;
	const machineTedi = sql<string | null>`COALESCE(
		(SELECT id FROM ${tedis} WHERE organization_id=${workItems.orgId} AND id=${workItems.stewardId} AND ${workItems.stewardType}='tedi' AND retired_at IS NULL AND status='active'),
		(SELECT id FROM ${tedis} WHERE organization_id=${workItems.orgId} AND id=${workItems.accountableOwnerId} AND ${workItems.accountableOwnerType}='tedi' AND retired_at IS NULL AND status='active'))`;
	const targetType = sql<string>`CASE WHEN ${machineTedi} IS NOT NULL THEN 'tedi' ELSE 'external_agent' END`;
	const targetId = sql<string>`COALESCE(${machineTedi},${workAttempts.executorId})`;
	// Joining principals let SQLite drive from every principal and rescan its
	// tenant's stopped events (10.4M rows per tick in production); an existence
	// check keeps the partial stopped-lane index as the driving scan.
	const eligible = and(
		stoppedLaneEvent,
		sql`EXISTS (SELECT 1 FROM ${externalAgentPrincipals} p WHERE p.organization_id = ${workAttempts.orgId} AND p.id = ${workAttempts.executorId} AND p.status = 'active')`,
		sql`${jsonRead(workAttempts.metadata, ["lane"], "boolean")} IS TRUE`,
		sql`${workItems.disposition} NOT IN ('completed','cancelled')`,
		sql`NOT EXISTS (SELECT 1 FROM work_interactions i WHERE i.org_id = ${workEvents.orgId} AND i.id = ${workEvents.id})`,
		sql`NOT EXISTS (SELECT 1 FROM work_attempts a WHERE a.org_id = ${workAttempts.orgId} AND a.work_item_id = ${workAttempts.workItemId} AND a.attempt_number > ${workAttempts.attemptNumber})`,
		sql`(${workEvents.eventType} = 'attempt.expired' OR (${jsonRead(workEvents.payload, ["heartbeatAt"])} = ${workAttempts.heartbeatAt} AND ${workAttempts.outcome} IS NULL))`,
	);
	const rows = await db
		.select({
			id: workEvents.id,
			sequence: workEvents.sequence,
			eventType: workEvents.eventType,
			title: workItems.title,
			workItemId: sql<string>`${workItems.id}`.as("lane_work_item_id"),
			orgId: workEvents.orgId,
			targetType: targetType.as("repair_target_type"),
			targetId: targetId.as("repair_target_id"),
			attemptNumber: workAttempts.attemptNumber,
			maxAttempts: workItems.maxAttempts,
			canRetry: workAttemptLimitAvailable(db).as("lane_can_retry"),
			latestTaskFailureId: laneLatestTaskFailure(db).as("lane_task_failure"),
		})
		.from(workEvents)
		.innerJoin(
			workAttempts,
			and(
				eq(workAttempts.orgId, workEvents.orgId),
				eq(workAttempts.id, workEvents.attemptId),
			),
		)
		.innerJoin(
			workItems,
			and(
				eq(workItems.orgId, workEvents.orgId),
				eq(workItems.id, workEvents.workItemId),
			),
		)
		.where(and(eligible, gt(workEvents.sequence, examinedThrough)))
		.orderBy(asc(workEvents.sequence))
		.limit(STOPPED_LANE_NOTICES_PER_CALL);
	let notified = 0;
	for (const row of rows) {
		const nextMover = { type: row.targetType, id: row.targetId };
		const stale = row.eventType === "lane.stale";
		const held = !stale && !row.canRetry;
		const nextMoverLabel = `${nextMover.type} ${nextMover.id}`;
		const prompt = stale
			? `Heartbeat delayed for /work/items/${row.workItemId}. The named next mover is ${nextMoverLabel}. Tedix is still checking the lease.`
			: `Runner lost contact with /work/items/${row.workItemId}. The named next mover is ${nextMoverLabel}. ${held ? laneTaskFailureHold(row.workItemId, row.latestTaskFailureId) : "Tedix can retry after backoff if the Work still qualifies for admission."}`;
		const laneLifecycle = {
			eventId: row.id,
			state: stale ? "stale" : held ? "blocked" : "failed",
			nextMover,
			recovery: {
				action: held ? "review" : "automatic_retry_once",
				attemptNumber: row.attemptNumber,
				maxAttempts: row.maxAttempts ?? 2,
			},
		};
		const created = await db
			.insert(workInteractions)
			.select(
				db
					.select({
						id: sql<string>`${row.id}`.as("id"),
						orgId: workAttempts.orgId,
						workItemId: workAttempts.workItemId,
						projectId: workItems.projectId,
						kind: sql<string>`'coordination'`.as("kind"),
						creatorType: sql<string>`'system'`.as("creator_type"),
						creatorId: sql<string>`'tedix'`.as("creator_id"),
						targetType: targetType.as("target_type"),
						targetId: targetId.as("target_id"),
						subject:
							sql<string>`${`${row.eventType === "lane.stale" ? "Lane stale" : "Lane failed"}: ${row.title}`}`.as(
								"subject",
							),
						prompt: sql<string>`${prompt}`.as("prompt"),
						metadata:
							sql<string>`${jsonParameter({ laneLifecycle, reason: "A stopped lane needs machine investigation, not human approval.", evidenceRefs: [`/work/items/${row.workItemId}`], notification: { state: "immediate" } })}`.as(
								"metadata",
							),
						dueAt:
							sql<string>`${new Date(Date.parse(now) + 3_600_000).toISOString()}`.as(
								"due_at",
							),
						createdAt: sql<string>`${now}`.as("created_at"),
						expiresAt:
							sql<string>`${new Date(Date.parse(now) + 86_400_000).toISOString()}`.as(
								"expires_at",
							),
					})
					.from(workAttempts)
					.innerJoin(
						workEvents,
						and(
							eq(workEvents.orgId, workAttempts.orgId),
							eq(workEvents.attemptId, workAttempts.id),
							eq(workEvents.id, row.id),
						),
					)
					.innerJoin(
						workItems,
						and(
							eq(workItems.orgId, workAttempts.orgId),
							eq(workItems.id, workAttempts.workItemId),
						),
					)
					.innerJoin(
						externalAgentPrincipals,
						and(
							eq(externalAgentPrincipals.organizationId, workAttempts.orgId),
							eq(externalAgentPrincipals.id, workAttempts.executorId),
							eq(externalAgentPrincipals.status, "active"),
						),
					)
					.where(
						and(
							eligible,
							sql`${targetType}=${row.targetType} AND ${targetId}=${row.targetId}`,
							eq(workAttempts.orgId, row.orgId),
							eq(workAttempts.workItemId, row.workItemId),
						),
					),
			)
			.onConflictDoNothing()
			.returning({ id: workInteractions.id });
		notified += created.length;
	}
	// A full page may have left due events behind it; a short one examined
	// every event up to the newest read above. Never moves backwards, so a
	// whole-ledger call that notices old events keeps the newer position.
	const examined =
		rows.length < STOPPED_LANE_NOTICES_PER_CALL
			? newest.sequence
			: rows.at(-1)!.sequence;
	await advancePlatformCronCheckpoint(db, {
		scheduleId: STOPPED_LANE_CHECKPOINT,
		through: String(examined),
		mode: "numeric",
	});
	return notified;
}
