import { and, eq, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { booleanValue, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttemptOutcomes, workAttempts } from "../../schema/work-attempts";

export const TASK_LABEL_DIMENSIONS = [
	"difficulty",
	"area",
	"size",
	"effort",
] as const;

/**
 * These are observed proxies for scope and effort. Output tokens measure work
 * performed by the model without counting prompt replay or time spent waiting.
 * A cross-area change or a large change with high effort signals difficulty.
 */
export function realizedTaskFeatures(
	db: DbQueryClient,
	metadata: SQLWrapper,
	tokensOut: SQLWrapper,
	outcome: SQLWrapper,
): Record<(typeof TASK_LABEL_DIMENSIONS)[number], SQL> {
	const change = (key: string) =>
		jsonRead(db, metadata, ["runnerChanges", key], "number");
	const files = change("filesChanged");
	const areas = change("areaCount");
	const path = ["runnerChanges", "area"];
	const area = jsonRead(db, metadata, path);
	const observed = sql`${outcome} in ('succeeded', 'landed_unverified', 'failed', 'rejected')
		and coalesce(${jsonRead(db, metadata, ["failureSource"])}, '') not in ('runner', 'tedix')
		and coalesce(${jsonRead(db, metadata, ["failureClass"])}, '') <> 'environment'
		and coalesce(${jsonRead(db, metadata, ["agentTurnStarted"], "boolean")}, ${booleanValue(db, true)}) = ${booleanValue(db, true)}
		and coalesce(${jsonRead(db, metadata, ["routing", "capacityRefused"], "boolean")}, ${booleanValue(db, false)}) = ${booleanValue(db, false)}`;
	const size = sql`case when ${jsonType(db, metadata, ["runnerChanges", "filesChanged"])} = 'number' then
		case when ${files} >= 10 then 'large' when ${files} >= 3 then 'medium' when ${files} > 0 then 'small' end end`;
	const effort = sql`case when ${tokensOut} >= 40000 then 'large'
		when ${tokensOut} >= 8000 then 'medium' when ${tokensOut} > 0 then 'small' end`;
	const labels = {
		area: sql`case when ${jsonType(db, metadata, path)} = 'string' then ${area} end`,
		size,
		effort,
		difficulty: sql`case when ${jsonType(db, metadata, ["runnerChanges", "filesChanged"])} = 'number' and ${files} > 0 then
			case when (${jsonType(db, metadata, ["runnerChanges", "areaCount"])} = 'number' and ${areas} > 1)
				or (${files} >= 10 and ${tokensOut} >= 40000) then 'hard'
				when ${tokensOut} > 0 and ${tokensOut} < 8000 and ${files} < 3 then 'mechanical'
				when ${tokensOut} > 0 then 'general' end end`,
	};
	return {
		difficulty: sql`case when ${observed} then ${labels.difficulty} end`,
		area: sql`case when ${observed} then ${labels.area} end`,
		size: sql`case when ${observed} then ${labels.size} end`,
		effort: sql`case when ${observed} then ${labels.effort} end`,
	};
}

/** Older outcome rows can still use the original Attempt's settled telemetry. */
export function historicalTaskFeatures(db: DbQueryClient) {
	const outcomes = coreTable(db, workAttemptOutcomes);
	const attempts = coreTable(db, workAttempts);
	const historical = realizedTaskFeatures(
		db,
		attempts.metadata,
		outcomes.tokensOut,
		outcomes.outcome,
	);
	return (key: (typeof TASK_LABEL_DIMENSIONS)[number]) =>
		sql<
			string | null
		>`case when ${jsonType(db, outcomes.metadata, ["realizedTaskFeatures"])} = 'object'
			then ${jsonRead(db, outcomes.metadata, ["realizedTaskFeatures", key])}
			else ${db
				.select({ label: historical[key].as("historical_label") })
				.from(attempts)
				.where(
					and(
						eq(attempts.id, outcomes.attemptId),
						eq(attempts.orgId, outcomes.orgId),
						eq(attempts.workItemId, outcomes.workItemId),
					),
				)} end`;
}
