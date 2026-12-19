import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, unixTime } from "../../core-store/dialect";
import { realizedTaskFeatures } from "./realized-task-features";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttemptOutcome,
	type WorkAttemptOutcomeDecider,
	type WorkAttemptRuntimeState,
	workAttemptOutcomes as d1WorkAttemptOutcomes,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";
import { workItems as d1WorkItems } from "../../schema/work-items";
import {
	workBudgetEnvelopes as d1WorkBudgetEnvelopes,
	workBudgetReservations as d1WorkBudgetReservations,
} from "../../schema/work-factory";

/**
 * The exact terminal write this insert must follow. `version` is the Attempt
 * version the settling batch writes (`prior.version + 1` for an executor
 * settle, `timedOut.version + 1` for an expiry): the predicates match only
 * when THIS batch won the flip, never for a concurrent settler's row.
 */
export interface AttemptOutcomeInsertFence {
	attemptId: string;
	orgId: string;
	workItemId: string;
	version: number;
	runtimeState: WorkAttemptRuntimeState;
	outcome: WorkAttemptOutcome;
	finishedAt: string;
	/**
	 * Spend the settling executor reported, in micros. When absent the row
	 * takes the amount the batch charged the budget reservation
	 * (`consumed_micros`), which heartbeat commits already track.
	 */
	costMicros?: number | null;
}

export function buildAttemptOutcomeInsert(
	db: DbQueryClient,
	params: AttemptOutcomeInsertFence,
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const attempts = coreTable(db, d1WorkAttempts);
	const items = coreTable(db, d1WorkItems);
	const budgets = coreTable(db, d1WorkBudgetReservations);
	const envelopes = coreTable(db, d1WorkBudgetEnvelopes);
	const committed =
		params.costMicros === undefined || params.costMicros === null
			? sql`NULL`
			: sql`${Math.max(0, Math.trunc(params.costMicros))}`;
	const jsonObject = (fields: ReturnType<typeof sql>) =>
		coreStore(db) === "postgres"
			? sql`jsonb_build_object(${fields})`
			: sql`json_object(${fields})`;
	const realized = realizedTaskFeatures(
		db,
		attempts.metadata,
		jsonRead(db, attempts.metadata, ["runnerMetrics", "tokensOut"], "number"),
		attempts.outcome,
	);
	const labels =
		jsonObject(sql`'difficulty', ${realized.difficulty}, 'area', ${realized.area},
		'size', ${realized.size}, 'effort', ${realized.effort}`);
	const fields = sql`'routing', ${jsonRead(db, attempts.metadata, ["routing"], "json")},
		'rateVersionIds', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "rateVersionIds"], "json")},
		'costBasis', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "costBasis"])},
		'usage', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "usage"], "json")},
		'cachedTokens', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "cachedTokens"], "number")},
		'reasoningTokens', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "reasoningTokens"], "number")},
		'cacheWriteTokens', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "cacheWriteTokens"], "number")},
		'tools', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "tools"], "json")},
		'subscription', ${jsonRead(db, attempts.metadata, ["runnerMetrics", "subscription"], "json")},
		'expectedCostUsd', ${jsonRead(db, attempts.metadata, ["expectedCostUsd"], "number")},
		'expectedCostSource', ${jsonRead(db, attempts.metadata, ["expectedCostSource"])},
		'actualCostMicros', ${jsonRead(db, attempts.metadata, ["actualCostMicros"], "number")},
		'costVariance', ${jsonRead(db, attempts.metadata, ["costVariance"], "number")},
		'workClass', ${items.workClass},
		'realizedTaskFeatures', ${labels},
		'workLabels', ${jsonRead(db, attempts.metadata, ["workLabels"], "json")}`;
	return db
		.insert(outcomes)
		.select(
			db
				.select({
					id: sql<string>`${crypto.randomUUID()}`.as("wao_id"),
					orgId: attempts.orgId,
					workItemId: attempts.workItemId,
					attemptId: attempts.id,
					admissionId: attempts.admissionId,
					attemptNumber: attempts.attemptNumber,
					workKind: items.workKind,
					riskLevel: items.riskLevel,
					projectId: items.projectId,
					size: jsonRead(db, items.metadata, ["size"]).as("wao_size"),
					tags: sql<
						string[] | null
					>`${jsonRead(db, items.metadata, ["tags"], "json")}`.as("wao_tags"),
					workItemVersion: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["dispatchVersion"], "number")}`.as(
						"wao_work_version",
					),
					executorType: attempts.executorType,
					executorId: attempts.executorId,
					tool: sql<string>`COALESCE(${jsonRead(db, attempts.metadata, ["routing", "executor"])}, ${jsonRead(db, attempts.metadata, ["runnerMetrics", "harness"])}, ${jsonRead(db, attempts.metadata, ["runnerTelemetry", "executor"])}, ${jsonRead(db, attempts.metadata, ["runnerMetrics", "tool"])}, ${attempts.executorType})`.as(
						"wao_tool",
					),
					model: sql<
						string | null
					>`COALESCE(${jsonRead(db, attempts.metadata, ["runnerMetrics", "modelId"])}, ${jsonRead(db, attempts.metadata, ["runnerTelemetry", "model"])}, ${jsonRead(db, attempts.metadata, ["routing", "model"])}, ${jsonRead(db, attempts.metadata, ["routing", "configuredModel"])})`.as(
						"wao_model",
					),
					effort: sql<
						string | null
					>`COALESCE(${jsonRead(db, attempts.metadata, ["runnerMetrics", "effort"])}, ${jsonRead(db, attempts.metadata, ["routing", "effort"])}, ${jsonRead(db, attempts.metadata, ["runnerTelemetry", "reasoningEffort"])})`.as(
						"wao_effort",
					),
					// Which mechanism picked these settings: an exploration draw
					// (by the rules or after Clef's pick), then a Clef choice that
					// did not fall back to the rules, then the routing rules.
					decider:
						sql<WorkAttemptOutcomeDecider | null>`CASE WHEN ${jsonRead(db, attempts.metadata, ["routing", "exploration"])} IS NOT NULL OR ${jsonRead(db, attempts.metadata, ["routing", "clef", "exploration"])} IS NOT NULL THEN 'explore' WHEN ${jsonRead(db, attempts.metadata, ["routing", "clef"])} IS NOT NULL AND ${jsonRead(db, attempts.metadata, ["routing", "clef", "fallbackReason"])} IS NULL THEN 'clef' WHEN ${jsonRead(db, attempts.metadata, ["routing"])} IS NOT NULL THEN 'rules' END`.as(
							"wao_decider",
						),
					tokensIn: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["runnerMetrics", "tokensIn"], "number")}`.as(
						"wao_tokens_in",
					),
					tokensOut: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["runnerMetrics", "tokensOut"], "number")}`.as(
						"wao_tokens_out",
					),
					costMicros: sql<
						number | null
					>`COALESCE(${committed}, (SELECT SUM(committed_budget.consumed_micros) FROM ${budgets} AS committed_budget JOIN ${envelopes} e ON e.org_id=committed_budget.org_id AND e.id=committed_budget.envelope_id AND e.mode='stop' WHERE committed_budget.org_id=${attempts.orgId} AND committed_budget.work_item_id=${attempts.workItemId} AND committed_budget.admission_id=${attempts.admissionId}))`.as(
						"wao_cost_micros",
					),
					estimatedCostUsd: sql<
						number | null
					>`${jsonRead(db, attempts.metadata, ["runnerMetrics", "estimatedCostUsd"], "number")}`.as(
						"wao_estimated_cost_usd",
					),
					startedAt: attempts.startedAt,
					finishedAt: attempts.finishedAt,
					wallTimeMs:
						sql<number>`(${unixTime(db, attempts.finishedAt)} - ${unixTime(db, attempts.startedAt)}) * 1000`.as(
							"wao_wall_time_ms",
						),
					outcome: sql<WorkAttemptOutcome>`${attempts.outcome}`.as(
						"wao_outcome",
					),
					metadata: sql<Record<string, JsonValue>>`${jsonObject(fields)}`.as(
						"wao_metadata",
					),
				})
				.from(attempts)
				.innerJoin(
					items,
					and(
						eq(items.orgId, attempts.orgId),
						eq(items.id, attempts.workItemId),
					),
				)
				.where(
					and(
						eq(attempts.id, params.attemptId),
						eq(attempts.orgId, params.orgId),
						eq(attempts.workItemId, params.workItemId),
						eq(attempts.version, params.version),
						eq(attempts.runtimeState, params.runtimeState),
						eq(attempts.finishedAt, params.finishedAt),
						eq(attempts.outcome, params.outcome),
					),
				),
		)
		.onConflictDoNothing();
}

/**
 * Stamp `reworked_at` on the Work Item's earlier outcome rows when a fresh
 * Attempt is admitted. The EXISTS fence binds the mark to the insert this
 * batch performs: a refused admission leaves every row untouched, and the
 * `reworked_at IS NULL` guard keeps each row's stamp at the admission of its
 * first successor.
 */
export function buildMarkAttemptOutcomesReworked(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		at: string;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const attempts = coreTable(db, d1WorkAttempts);
	return db
		.update(outcomes)
		.set({ reworkedAt: params.at })
		.where(
			and(
				eq(outcomes.orgId, params.orgId),
				eq(outcomes.workItemId, params.workItemId),
				ne(outcomes.attemptId, params.attemptId),
				isNull(outcomes.reworkedAt),
				sql`EXISTS (SELECT 1 FROM ${attempts} AS admitted_attempt WHERE admitted_attempt.id=${params.attemptId} AND admitted_attempt.org_id=${outcomes.orgId} AND admitted_attempt.work_item_id=${outcomes.workItemId})`,
			),
		);
}
