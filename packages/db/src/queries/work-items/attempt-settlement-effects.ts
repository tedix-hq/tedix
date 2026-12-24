import { and, eq, sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	workAttemptMessages,
	workAttemptSteps,
	workAttempts,
	workBudgetReservations,
	workResourceReservations,
} from "../../schema-pg/core";
import type { WorkAttempt } from "../../schema/work-attempts";
import { budgetSettlementValues } from "./attempt-expiry";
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
	return { releaseResources, consumeBudgets, refuseLateFollowUps };
}
