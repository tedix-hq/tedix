/** Settled Attempt steps that were copied to the D1 log partitions. */
import { and, asc, desc, eq, gt, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workAttemptSteps } from "../../schema/work-attempt-activity";
import type { AttemptStepScope } from "./attempt-step-archive";

/** The same reads as `workAttemptStepQueries`, on one partition. */
export function partitionAttemptStepQueries(
	partition: DbQueryClient,
	scope: AttemptStepScope,
) {
	const where = and(
		eq(workAttemptSteps.orgId, scope.orgId),
		eq(workAttemptSteps.workItemId, scope.workItemId),
		eq(workAttemptSteps.attemptId, scope.attemptId),
	);
	return {
		page: (limit: number, snapshot: boolean, afterSeq?: number) =>
			partition
				.select()
				.from(workAttemptSteps)
				.where(
					and(
						where,
						!snapshot && afterSeq !== undefined
							? gt(workAttemptSteps.seq, afterSeq)
							: undefined,
					),
				)
				.orderBy(
					snapshot ? desc(workAttemptSteps.seq) : asc(workAttemptSteps.seq),
				)
				.limit(limit),
		bounds: () =>
			partition
				.select({
					earliestSeq: sql<number | null>`min(${workAttemptSteps.seq})`.as(
						"earliest_seq",
					),
					latestSeq: sql<number | null>`max(${workAttemptSteps.seq})`.as(
						"latest_seq",
					),
				})
				.from(workAttemptSteps)
				.where(where),
		last: () =>
			partition
				.select({
					stepAttemptId: workAttemptSteps.attemptId,
					seq: workAttemptSteps.seq,
					at: workAttemptSteps.at,
					kind: workAttemptSteps.kind,
					text: workAttemptSteps.text,
				})
				.from(workAttemptSteps)
				.where(where)
				.orderBy(desc(workAttemptSteps.seq))
				.limit(1),
	};
}
