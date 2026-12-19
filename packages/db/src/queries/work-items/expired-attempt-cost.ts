import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, asc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonType, jsonWrite } from "../../core-store/dialect";
import {
	workAttemptOutcomes as d1WorkAttemptOutcomes,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";

/**
 * Outcome rows of expired Attempts whose last runner sample carried token
 * usage that was never priced. Settlement prices usage; an expiry keeps only
 * the sample, and a terminal Attempt row is immutable, so the price goes on
 * the outcome row that cost reports and routing calibration read. Finds
 * candidates through `idx_work_attempt_expiry` and the unique outcome index.
 */
export async function listUnpricedExpiredAttempts(
	db: DbQueryClient,
	params: { since: string; until: string; limit: number },
) {
	const attempts = coreTable(db, d1WorkAttempts);
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	return db
		.select({
			id: attempts.id,
			orgId: attempts.orgId,
			metadata: attempts.metadata,
		})
		.from(attempts)
		.innerJoin(outcomes, eq(outcomes.attemptId, attempts.id))
		.where(
			and(
				eq(attempts.runtimeState, "expired"),
				sql`${attempts.expiresAt} > ${params.since} AND ${attempts.expiresAt} <= ${params.until}`,
				sql`${outcomes.estimatedCostUsd} IS NULL`,
				sql`${jsonType(db, outcomes.metadata, ["usage"])} = 'object'`,
				sql`${jsonRead(db, outcomes.metadata, ["costBasis"])} IS NULL`,
				sql`${jsonRead(db, outcomes.metadata, ["recoveredRunnerMetrics"], "json")} IS NULL`,
			),
		)
		.orderBy(asc(attempts.expiresAt), asc(attempts.id))
		.limit(Math.min(Math.max(Math.trunc(params.limit), 1), 50));
}

/**
 * Store the price of an expired Attempt's sampled usage on its outcome row.
 * A `costBasis` of "unknown" marks it tried, so it is not read again.
 */
export async function recordExpiredAttemptCost(
	db: DbQueryClient,
	params: {
		attemptId: string;
		orgId: string;
		costBasis: string;
		costReason?: JsonValue;
		estimatedCostUsd: number | null;
		rateVersionIds: string[];
		costTypeSegments: JsonValue;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	let metadata = sql`${outcomes.metadata}`;
	for (const [key, value] of [
		["costBasis", params.costBasis],
		["costReason", params.costReason ?? null],
		["rateVersionIds", params.rateVersionIds],
		["costTypeSegments", params.costTypeSegments],
	] as const)
		metadata = jsonWrite(db, metadata, [key], value);
	await db
		.update(outcomes)
		.set({ estimatedCostUsd: params.estimatedCostUsd, metadata })
		.where(
			and(
				eq(outcomes.attemptId, params.attemptId),
				eq(outcomes.orgId, params.orgId),
				sql`${outcomes.estimatedCostUsd} IS NULL`,
				sql`${jsonRead(db, outcomes.metadata, ["costBasis"])} IS NULL`,
				sql`${jsonType(db, outcomes.metadata, ["recoveredRunnerMetrics"])} IS NULL`,
			),
		);
}

/** One harness receipt replaces a partial heartbeat sample on the outcome. */
export async function recordRecoveredRunnerUsage(
	db: DbQueryClient,
	input: {
		orgId: string;
		workItemId: string;
		attemptId: string;
		metrics: Record<string, JsonValue>;
	},
) {
	const outcomes = coreTable(db, d1WorkAttemptOutcomes);
	const { metrics } = input;
	const [row] = await db
		.update(outcomes)
		.set({
			metadata: jsonWrite(
				db,
				outcomes.metadata,
				["recoveredRunnerMetrics"],
				metrics,
			),
			tokensIn: Number(metrics.tokensIn),
			tokensOut: Number(metrics.tokensOut),
			estimatedCostUsd:
				typeof metrics.estimatedCostUsd === "number"
					? metrics.estimatedCostUsd
					: null,
		})
		.where(
			and(
				eq(outcomes.orgId, input.orgId),
				eq(outcomes.workItemId, input.workItemId),
				eq(outcomes.attemptId, input.attemptId),
				sql`${outcomes.outcome} IN ('expired', 'failed')`,
				eq(outcomes.executorType, "external_agent"),
				sql`${jsonType(db, outcomes.metadata, ["recoveredRunnerMetrics"])} IS NULL`,
			),
		)
		.returning({ id: outcomes.id });
	return !!row;
}
