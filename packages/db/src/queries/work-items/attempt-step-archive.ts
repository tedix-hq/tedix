import { workAttemptSteps as partitionAttemptSteps } from "../../schema/work-attempt-activity";
import { workAttemptSteps, workAttempts } from "../../schema-pg/tables/work";
import { and, eq, gt, asc, desc, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkAttempt } from "../../schema/work-attempts";
import { ACTIVE_ATTEMPT_STATES, WorkFactoryError } from "./factory-state";
import { partitionAttemptStepQueries } from "./attempt-step-partitions";

export type AttemptStepScope = Pick<WorkAttempt, "orgId" | "workItemId"> & {
	attemptId: string;
};

export function isWorkAttemptHistorySettled(
	attempt: Pick<WorkAttempt, "runtimeState" | "outcome" | "finishedAt">,
): boolean {
	return (
		attempt.outcome !== null &&
		attempt.finishedAt !== null &&
		!(ACTIVE_ATTEMPT_STATES as readonly string[]).includes(attempt.runtimeState)
	);
}

/** Attempt steps in the Postgres core. Partitions: `partitionAttemptStepQueries`. */
export function workAttemptStepQueries(
	db: DbQueryClient,
	scope: AttemptStepScope,
) {
	const where = and(
		eq(workAttemptSteps.orgId, scope.orgId),
		eq(workAttemptSteps.workItemId, scope.workItemId),
		eq(workAttemptSteps.attemptId, scope.attemptId),
	);
	return {
		page: (limit: number, snapshot: boolean, afterSeq?: number) =>
			db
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
			db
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
			db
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

// Keep copies bounded so a pilot can resume with the sequence of its last
// verified step. The destination is the active partition selected by the operator.
const COPY_PAGE_SIZE = 100;
const COPY_INSERT_SIZE = 11;

/** Copy and verify one page of a settled Attempt. Core is the source of truth. */
export async function copySettledWorkAttemptSteps(
	core: DbQueryClient,
	logs: DbQueryClient,
	scope: AttemptStepScope & { afterSeq?: number },
) {
	const attempts = workAttempts;
	const [attempt] = await core
		.select({
			runtimeState: attempts.runtimeState,
			outcome: attempts.outcome,
			finishedAt: attempts.finishedAt,
		})
		.from(attempts)
		.where(
			and(
				eq(attempts.orgId, scope.orgId),
				eq(attempts.workItemId, scope.workItemId),
				eq(attempts.id, scope.attemptId),
			),
		)
		.limit(1);
	if (!attempt)
		throw new WorkFactoryError(
			"NOT_FOUND",
			"Attempt was not found on this Work Item",
		);
	if (!isWorkAttemptHistorySettled(attempt))
		throw new WorkFactoryError(
			"NOT_READY",
			"Only settled Attempt steps can be copied",
		);

	const rows = await workAttemptStepQueries(core, scope).page(
		COPY_PAGE_SIZE + 1,
		false,
		scope.afterSeq,
	);
	const page = rows.slice(0, COPY_PAGE_SIZE);
	for (let offset = 0; offset < page.length; offset += COPY_INSERT_SIZE) {
		await logs
			.insert(partitionAttemptSteps)
			.values(page.slice(offset, offset + COPY_INSERT_SIZE))
			.onConflictDoNothing();
	}
	const copied = await partitionAttemptStepQueries(logs, scope).page(
		page.length + 1,
		false,
		scope.afterSeq,
	);
	const verified =
		rows.length > COPY_PAGE_SIZE ? copied.slice(0, COPY_PAGE_SIZE) : copied;
	if (JSON.stringify(page) !== JSON.stringify(verified))
		throw new Error("Archived Attempt steps differ from the core page");
	return {
		verifiedRows: page.length,
		nextAfterSeq: rows.length > COPY_PAGE_SIZE ? page.at(-1)!.seq : null,
	};
}
