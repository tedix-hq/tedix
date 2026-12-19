import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, sqliteIndexHint } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workBudgetReservations as d1WorkBudgetReservations,
	workResourceReservations as d1WorkResourceReservations,
} from "../../schema/work-factory";
import {
	workAttemptMessages as d1WorkAttemptMessages,
	workAttemptSteps as d1WorkAttemptSteps,
} from "../../schema/work-attempt-activity";
import {
	type WorkAttempt,
	type WorkAttemptRuntimeState,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { budgetSettlementValues } from "./attempt-expiry";
import type { SettleWorkItemAttemptParams } from "./attempt-settlement-state";

export function buildAttemptSettlementEffectStatements(
	db: DbQueryClient,
	params: SettleWorkItemAttemptParams,
	state: {
		prior: WorkAttempt;
		runtimeState: WorkAttemptRuntimeState;
		settledAt: string;
		resolvedCostMicros: number | undefined;
		actualCostMicros: number | null;
	},
) {
	const {
		prior,
		runtimeState,
		settledAt,
		resolvedCostMicros,
		actualCostMicros,
	} = state;
	const workAttempts = coreTable(db, d1WorkAttempts);
	const workAttemptSteps = coreTable(db, d1WorkAttemptSteps);
	const workAttemptMessages = coreTable(db, d1WorkAttemptMessages);
	const workResourceReservations = coreTable(db, d1WorkResourceReservations);
	const workBudgetReservations = coreTable(db, d1WorkBudgetReservations);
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
				coreStore(db) === "d1"
					? sql`${sqliteIndexHint(db, workResourceReservations.orgId)} = ${params.orgId}`
					: eq(workResourceReservations.orgId, params.orgId),
				eq(workResourceReservations.workItemId, params.workItemId),
				sql`${workResourceReservations.admissionId} = ${prior.admissionId}`,
				eq(workResourceReservations.state, "active"),
				sql`EXISTS (SELECT 1 FROM work_attempts AS settlement_winner WHERE settlement_winner.id=${params.attemptId} AND settlement_winner.admission_id=${workResourceReservations.admissionId} AND settlement_winner.org_id=${workResourceReservations.orgId} AND settlement_winner.work_item_id=${workResourceReservations.workItemId} AND settlement_winner.version=${prior.version + 1} AND settlement_winner.runtime_state=${runtimeState})`,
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
				coreStore(db) === "d1"
					? sql`${sqliteIndexHint(db, workBudgetReservations.orgId)} = ${params.orgId}`
					: eq(workBudgetReservations.orgId, params.orgId),
				eq(workBudgetReservations.workItemId, params.workItemId),
				sql`${workBudgetReservations.admissionId} = ${prior.admissionId}`,
				eq(workBudgetReservations.state, "active"),
				sql`EXISTS (SELECT 1 FROM work_attempts AS settlement_winner WHERE settlement_winner.id=${params.attemptId} AND settlement_winner.admission_id=${workBudgetReservations.admissionId} AND settlement_winner.org_id=${workBudgetReservations.orgId} AND settlement_winner.work_item_id=${workBudgetReservations.workItemId} AND settlement_winner.version=${prior.version + 1} AND settlement_winner.runtime_state=${runtimeState})`,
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
					sql`EXISTS (SELECT 1 FROM ${workAttemptMessages} WHERE ${workAttemptMessages.attemptId} = ${workAttempts.id} AND ${workAttemptMessages.orgId} = ${workAttempts.orgId} AND ${workAttemptMessages.workItemId} = ${workAttempts.workItemId} AND ${workAttemptMessages.kind} = 'follow_up' AND ${workAttemptMessages.appliedAt} IS NULL)`,
				),
			),
	);
	return { releaseResources, consumeBudgets, refuseLateFollowUps };
}
