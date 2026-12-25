import type { DbQueryClient } from "../../query-client";
import type { WorkAttempt } from "../../schema/work-attempts";
import { getRecordedWorkItemAttempt } from "./attempt-reads";
import type { SettleWorkItemAttemptParams } from "./attempt-settlement-state";
import { WorkFactoryError } from "./factory-state";

/**
 * The settled Attempt when the same caller settles it again with the same
 * outcome, so a retry neither charges again nor reads as stale. Null when the
 * Attempt has not settled or another caller asks; the ownership check then
 * decides. The same caller with another outcome is refused.
 */
export async function findRecordedSettlement(
	db: DbQueryClient,
	params: Pick<
		SettleWorkItemAttemptParams,
		| "orgId"
		| "workItemId"
		| "attemptId"
		| "executor"
		| "sessionId"
		| "externalSessionKey"
		| "outcome"
	>,
): Promise<WorkAttempt | null> {
	const attempt = await getRecordedWorkItemAttempt(db, params);
	if (
		!attempt?.outcome ||
		!attempt.finishedAt ||
		attempt.executorType !== params.executor.type ||
		attempt.executorId !== params.executor.id ||
		attempt.executorSessionId !== (params.sessionId ?? null) ||
		attempt.externalSessionKey !== (params.externalSessionKey ?? null)
	)
		return null;
	if ((attempt.metadata.requestedOutcome ?? attempt.outcome) !== params.outcome)
		throw new WorkFactoryError(
			"STALE_ATTEMPT",
			`Attempt ${params.attemptId} already settled with another result`,
		);
	return attempt;
}
