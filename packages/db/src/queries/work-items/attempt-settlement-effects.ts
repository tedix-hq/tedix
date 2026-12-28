import { and, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workAttemptMessages,
	workAttemptSteps,
	workAttempts,
	workBudgetReservations,
	workItems,
	workResourceReservations,
} from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import type { WorkAttempt } from "../../schema/work-attempts";
import { budgetSettlementValues } from "./attempt-expiry-statements";
import type { SettleWorkItemAttemptParams } from "./attempt-settlement-state";

export function buildAttemptSettlementEffectStatements(
	db: DbQueryClient,
	params: SettleWorkItemAttemptParams,
	state: {
		prior: WorkAttempt;
		settledAt: string;
		resolvedCostMicros: number | undefined;
		actualCostMicros: number | null;
		winner: SQL;
	},
) {
	const { prior, settledAt, resolvedCostMicros, actualCostMicros, winner } =
		state;
	// As in expiry, seek the admission before checking its winning Attempt.
	const releaseResources = db
		.update(workResourceReservations)
		.set({
			state: "released",
			settledAt,
			version: sql`${workResourceReservations.version} + 1`,
		})
		.where(
			and(
				eq(workResourceReservations.orgId, params.orgId),
				eq(workResourceReservations.workItemId, params.workItemId),
				sql`${workResourceReservations.admissionId} = ${prior.admissionId}`,
				eq(workResourceReservations.state, "active"),
				winner,
			),
		);
	const consumeBudgets = db
		.update(workBudgetReservations)
		.set({
			...budgetSettlementValues(db, {
				committedMicros: resolvedCostMicros,
				alertActualMicros: actualCostMicros,
				fullOnUnknown:
					params.outcome === "succeeded" ||
					params.outcome === "landed_unverified" ||
					params.outcome === "failed" ||
					params.outcome === "rejected",
			}),
			settledAt,
			version: sql`${workBudgetReservations.version} + 1`,
		})
		.where(
			and(
				eq(workBudgetReservations.orgId, params.orgId),
				eq(workBudgetReservations.workItemId, params.workItemId),
				sql`${workBudgetReservations.admissionId} = ${prior.admissionId}`,
				eq(workBudgetReservations.state, "active"),
				winner,
			),
		);
	const refuseLateFollowUps = db.insert(workAttemptSteps).select(
		db
			.select({
				id: sql<string>`${crypto.randomUUID()}`.as("step_id"),
				orgId: workAttempts.orgId,
				workItemId: workAttempts.workItemId,
				attemptId: workAttempts.id,
				seq: sql<number>`(SELECT coalesce(max(step.seq), -1) + 1 FROM work_attempt_steps step WHERE step.attempt_id = ${params.attemptId})`.as(
					"step_seq",
				),
				at: sql<number>`${Date.parse(settledAt)}`.as("step_at"),
				kind: sql<"error">`'error'`.as("step_kind"),
				text: sql<string>`'Follow-up not applied: the run ended before another turn could start.'`.as(
					"step_text",
				),
				choices: sql<null>`NULL`.as("step_choices"),
			})
			.from(workAttempts)
			.where(
				and(
					eq(workAttempts.id, params.attemptId),
					eq(workAttempts.orgId, params.orgId),
					eq(workAttempts.workItemId, params.workItemId),
					eq(workAttempts.version, prior.version + 1),
					eq(workAttempts.finishedAt, settledAt),
					eq(workAttempts.outcome, params.outcome),
					winner,
					sql`EXISTS (SELECT 1 FROM ${workAttemptMessages} WHERE ${workAttemptMessages.attemptId} = ${workAttempts.id} AND ${workAttemptMessages.orgId} = ${workAttempts.orgId} AND ${workAttemptMessages.workItemId} = ${workAttempts.workItemId} AND ${workAttemptMessages.kind} = 'follow_up' AND ${workAttemptMessages.appliedAt} IS NULL)`,
				),
			),
	);
	const recovered =
		params.outcome === "succeeded" &&
		prior.metadata.lane === true &&
		prior.executorType === "external_agent" &&
		prior.externalSessionKey
			? runnerRecoveryStatements(db, prior, settledAt, winner)
			: [];
	return { releaseResources, consumeBudgets, refuseLateFollowUps, recovered };
}

// A later start by the same machine principal and harness proves runner
// recovery. Provider sign-ins, grants and project access need separate proof.
export function runnerRecoveryStatements(
	db: DbQueryClient,
	prior: Pick<
		WorkAttempt,
		"orgId" | "executorId" | "externalSessionKey" | "startedAt"
	>,
	at: string,
	winner: SQL,
) {
	const q = workInteractions;
	const fence = crypto.randomUUID();
	const capability = sql`trim(lower(regexp_replace(a.metadata #>> '{laneResult,blocked,capability}', '[:_. -]+', ' ', 'g')))`;
	const harness = prior.externalSessionKey?.split(":", 1)[0] ?? "";
	const lane = harness.toLowerCase().replace(/[:_. -]+/g, " ") + " ";
	// Strip a named harness only when the successful run proves that harness works.
	const fault = sql`CASE WHEN starts_with(${capability}, ${lane})
		THEN substr(${capability}, ${lane.length + 1})
		WHEN ${harness === "claude-code"} AND starts_with(${capability}, 'claude ')
		THEN substr(${capability}, 8) ELSE ${capability} END`;
	return [
		db
			.update(q)
			.set({
				status: "cancelled",
				cancelledAt: at,
				resolutionFence: fence,
				version: sql`${q.version} + 1`,
			})
			.where(
				and(
					winner,
					eq(q.orgId, prior.orgId),
					eq(q.status, "open"),
					eq(q.source, "work-run-block"),
					eq(q.kind, "handoff"),
					eq(q.creatorType, "system"),
					sql`${q.createdAt} < ${prior.startedAt}`,
					sql`(${q.expiresAt} IS NULL OR ${q.expiresAt} > ${at})`,
					sql`EXISTS (SELECT FROM ${workAttempts} a
				WHERE a.org_id = ${q.orgId} AND a.work_item_id = ${q.workItemId}
				AND a.finished_at = ${q.createdAt} AND a.executor_type = 'external_agent'
				AND a.executor_id = ${prior.executorId}
				AND split_part(a.external_session_key, ':', 1) = split_part(${prior.externalSessionKey}, ':', 1)
				AND a.outcome = 'cancelled' AND a.metadata #>> '{laneResult,outcome}' = 'blocked'
				AND a.metadata #>> '{laneResult,blocked,kind}' = 'capability'
				AND ${fault} ~ '^(runner |dispatcher |tedix cli |lane )?(expired sign in|sign in expired|missing (source )?checkout|(source )?checkout missing|(newer )?credential store version( mismatch)?)$')`,
				),
			),
		db
			.update(workItems)
			.set({ metadata: sql`${workItems.metadata} - 'runBlock'` })
			.where(
				and(
					eq(workItems.orgId, prior.orgId),
					sql`${workItems.metadata} #>> '{runBlock,kind}' = 'capability'`,
					sql`(${workItems.id}, ${workItems.metadata} #>> '{runBlock,interactionId}')
					IN (SELECT r.work_item_id, r.id FROM ${q} r
					WHERE r.org_id = ${prior.orgId} AND r.source = 'work-run-block'
					AND r.status = 'cancelled' AND r.resolution_fence = ${fence})`,
				),
			),
	];
}
