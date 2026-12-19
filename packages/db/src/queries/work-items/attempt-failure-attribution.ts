import { and, eq, getTableName, sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { containsText, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	workAttemptOutcomes as d1WorkAttemptOutcomes,
	workAttempts as d1WorkAttempts,
} from "../../schema/work-attempts";

/**
 * Who a failed or rejected Attempt's failure belongs to.
 * - `model`: the agent ran and its result failed or was rejected.
 * - `dispatch`: the run was refused or never handed to the model (quota,
 *   provider setup, credential exchange, preparation).
 * - `infrastructure`: the runner, harness, provider or Tedix broke the run.
 * - `unknown`: nothing recorded shows the model worked or what broke.
 * Only `model` failures count against a route.
 */
export type AttemptFailureAttribution =
	| "model"
	| "dispatch"
	| "infrastructure"
	| "unknown";

// Harness and provider errors the runner recorded as the agent's own result.
// Each was seen in production; a match is anchored to the recorded reason or
// the start of the result, never to the agent's free-form explanation.
const HARNESS_REASONS = ["Failed to execute statement"];
const HARNESS_RESULTS = [
	"The provider could not start this turn.",
	"The model returned the following errors: This model does not support assistant message prefill.",
];
// The runner could not read any result, so nothing shows who failed.
const UNREADABLE_RESULTS = ["No final message"];

/**
 * The attribution of one Attempt row. Failure provenance lives on the
 * original Attempt, including for historical outcome rows.
 */
export function attemptFailureAttributionOf(
	db: object,
	attempts: typeof d1WorkAttempts,
): SQL<AttemptFailureAttribution> {
	const read = (...path: string[]) => jsonRead(db, attempts.metadata, path);
	const source = read("failureSource");
	const category = read("failureCategory");
	const reason = read("failureReason");
	const result = (text: string) =>
		containsText(db, attempts.summary, `\n\nResult:\n${text}`);
	const any = (checks: SQL[]) => sql.join(checks, sql` or `);
	return sql<AttemptFailureAttribution>`(case
		when coalesce(${jsonRead(db, attempts.metadata, ["routing", "capacityRefused"], "boolean")} = true, false)
			or ${category} in ('credential_exchange', 'provider_quota', 'provider_setup')
			or ${read("failureStep")} in ('preparation', 'attempt_limit') then 'dispatch'
		when ${read("failureClass")} = 'environment'
			or ${source} in ('runner', 'tedix')
			or ${reason} in (${sql.join(
				HARNESS_REASONS.map((text) => sql`${text}`),
				sql`, `,
			)})
			or ${any(HARNESS_RESULTS.map(result))} then 'infrastructure'
		when ${any(UNREADABLE_RESULTS.map(result))} then 'unknown'
		when ${source} = 'agent'
			and coalesce(${jsonType(db, attempts.metadata, ["usage"])}, 'null') = 'null' then 'unknown'
		when ${source} = 'agent' or ${attempts.outcome} = 'rejected' then 'model'
		else 'unknown' end)`;
}

/**
 * The attribution of an outcome row's failure, read from its Attempt by key.
 * Null for an outcome that is not a failure or rejection. Without its
 * Attempt, a rejection is still a verdict on the result; a failure is unknown.
 */
export function outcomeFailureAttribution(
	db: DbQueryClient,
	outcomes: typeof d1WorkAttemptOutcomes,
): SQL<AttemptFailureAttribution | null> {
	const attempts = coreTable(db, d1WorkAttempts);
	// Name the outer table: a bare "org_id" inside the subquery is its own.
	const outer = (column: { name: string }) =>
		sql`${sql.identifier(getTableName(outcomes))}.${sql.identifier(column.name)}`;
	return sql<AttemptFailureAttribution | null>`(case
		when ${outcomes.outcome} in ('failed', 'rejected') then coalesce((${db
			.select({
				attribution: attemptFailureAttributionOf(db, attempts).as(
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
