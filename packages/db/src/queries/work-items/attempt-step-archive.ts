import { coreTable } from "../../core-store/client";
import { workAttemptSteps as d1WorkAttemptSteps } from "../../schema/work-attempt-activity";
import { workAttempts } from "../../schema-pg/core";
import { and, eq, gt, asc, desc, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkAttempt } from "../../schema/work-attempts";
import { ACTIVE_ATTEMPT_STATES, WorkFactoryError } from "./factory-state";

type AttemptStepScope = Pick<WorkAttempt, "orgId" | "workItemId"> & {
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

/** `db` is the core store or a D1 log partition, so the table follows the handle. */
export function workAttemptStepQueries(
	db: DbQueryClient,
	scope: AttemptStepScope,
) {
	const steps = coreTable(db, d1WorkAttemptSteps);
	const where = and(
		eq(steps.orgId, scope.orgId),
		eq(steps.workItemId, scope.workItemId),
		eq(steps.attemptId, scope.attemptId),
	);
	return {
		page: (limit: number, snapshot: boolean, afterSeq?: number) =>
			db
				.select()
				.from(steps)
				.where(
					and(
						where,
						!snapshot && afterSeq !== undefined
							? gt(steps.seq, afterSeq)
							: undefined,
					),
				)
				.orderBy(snapshot ? desc(steps.seq) : asc(steps.seq))
				.limit(limit),
		bounds: () =>
			db
				.select({
					earliestSeq: sql<number | null>`min(${steps.seq})`.as("earliest_seq"),
					latestSeq: sql<number | null>`max(${steps.seq})`.as("latest_seq"),
				})
				.from(steps)
				.where(where),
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
			.insert(d1WorkAttemptSteps)
			.values(page.slice(offset, offset + COPY_INSERT_SIZE))
			.onConflictDoNothing();
	}
	const copied = await workAttemptStepQueries(logs, scope).page(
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
