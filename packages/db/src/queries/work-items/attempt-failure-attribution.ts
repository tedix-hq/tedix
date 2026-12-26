import { workAttempts } from "../../schema-pg/core";
import { and, eq, getTableName, sql, type SQL } from "drizzle-orm";

import type { DbQueryClient } from "../../query-client";
import { workAttemptOutcomes as outcomes } from "../../schema-pg/core";

/**
 * Who a failed or rejected Attempt's failure belongs to.
 * - `model`: the agent ran and its result failed or was rejected.
 * - `dispatch`: the run was refused or never handed to the model (quota,
 *   provider setup, credential exchange, preparation).
 * - `infrastructure`: the runner, harness, provider or Tedix broke the run.
 * - `unknown`: nothing recorded shows the model worked or what broke.
 * Only `model` failures count against a route.
 *
 * The rules are the Postgres function work_attempt_failure_attribution, which
 * also fills work_attempt_routing_facts. Change them in a migration that
 * refills the affected facts.
 */
export type AttemptFailureAttribution =
	| "model"
	| "dispatch"
	| "infrastructure"
	| "unknown";

/**
 * The attribution of an outcome row's failure, read from its Attempt by key.
 * Null for an outcome that is not a failure or rejection. Without its
 * Attempt, a rejection is still a verdict on the result; a failure is unknown.
 */
export function outcomeFailureAttribution(
	db: DbQueryClient,
): SQL<AttemptFailureAttribution | null> {
	const attempts = workAttempts;
	// Name the outer table: a bare "org_id" inside the subquery is its own.
	const outer = (column: { name: string }) =>
		sql`${sql.identifier(getTableName(outcomes))}.${sql.identifier(column.name)}`;
	return sql<AttemptFailureAttribution | null>`(case
		when ${outcomes.outcome} in ('failed', 'rejected') then coalesce((${db
			.select({
				attribution:
					sql<AttemptFailureAttribution>`work_attempt_failure_attribution(${attempts.metadata}, ${attempts.summary}, ${attempts.outcome})`.as(
						"failure_attribution",
					),
			})
			.from(attempts)
			.where(
				and(
					eq(attempts.id, outer(outcomes.attemptId)),
					eq(attempts.orgId, outer(outcomes.orgId)),
					eq(attempts.workItemId, outer(outcomes.workItemId)),
				),
			)}), case when ${outcomes.outcome} = 'rejected' then 'model' else 'unknown' end)
		end)`;
}
