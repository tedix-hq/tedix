import { jsonRead } from "../../core-store/pg-sql";
import {
	workAdmissions,
	workAttempts,
	workEvents,
	workItems,
} from "../../schema-pg/tables/work";
import {
	and,
	count,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lte,
	max,
	not,
	notExists,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";

/** A successful run of this Work version must be closed or explicitly revised. */
export function laneDispatchHasNoSettledResult(db: DbQueryClient) {
	const attempts = workAttempts;
	const result = alias(attempts, "result");
	const newer = alias(attempts, "newer");
	const admission = alias(workAdmissions, "admission");
	return sql<boolean>`${notExists(
		db
			.select({ one: sql`1` })
			.from(result)
			.innerJoin(
				admission,
				and(
					eq(admission.id, result.admissionId),
					eq(admission.orgId, result.orgId),
					eq(admission.workItemId, result.workItemId),
				),
			)
			.where(
				and(
					eq(result.orgId, workItems.orgId),
					eq(result.workItemId, workItems.id),
					inArray(result.outcome, [
						"succeeded",
						"landed_unverified",
					]).inlineParams(),
					eq(admission.decision, "admitted").inlineParams(),
					eq(admission.workItemVersion, workItems.version),
					eq(admission.admissionSpecRevision, workItems.admissionSpecRevision),
					sql`coalesce(${jsonRead(workItems.metadata, ["decisionContinuation", "at"])}, '') <= coalesce(${result.finishedAt}, '')`,
					notExists(
						db
							.select({ one: sql`1` })
							.from(newer)
							.where(
								and(
									eq(newer.orgId, result.orgId),
									eq(newer.workItemId, result.workItemId),
									gt(newer.attemptNumber, result.attemptNumber),
								),
							),
					),
				),
			),
	)}`;
}

/**
 * A provider's exhausted quota refused the run before the Work was tried. The
 * runner marks that Attempt's routing so it spends no retry allowance.
 */
function quotaRefusal(db: object, metadata: SQLWrapper) {
	return sql`coalesce(${jsonRead(metadata, ["routing", "capacityRefused"], "boolean")} = true, false)`;
}

export function laneEnvironmentFailure(db: object, metadata: SQLWrapper) {
	return sql`coalesce(${jsonRead(metadata, ["failureClass"])}, '') = 'environment'
		OR coalesce(${jsonRead(metadata, ["failureSource"])}, '') IN ('runner', 'tedix')
		OR ${quotaRefusal(db, metadata)}`;
}

// Expiry is authoritative even if the runner disappeared without writing a receipt.
// Older runners already wrote a source and step for failures they could attribute.
function laneFailureCause(
	db: object,
	failure: ReturnType<typeof laneFailureTable>,
) {
	const { metadata, outcome } = failure;
	const source = jsonRead(metadata, ["failureSource"]);
	return sql`CASE
		WHEN ${outcome} IS NULL OR ${outcome} = 'expired' THEN 'lease_expired'
		WHEN ${quotaRefusal(db, metadata)} THEN 'provider_quota'
		WHEN ${jsonRead(metadata, ["failureClass"])} = 'environment'
			OR ${source} IN ('runner', 'tedix') THEN coalesce(
			nullif(${jsonRead(metadata, ["failureCategory"])}, 'runner_error'),
			${jsonRead(metadata, ["failureStep"])}, ${source}, 'environment')
		ELSE 'task'
	END`;
}

function laneFailureTable(db: DbQueryClient) {
	return alias(workAttempts, "failure");
}

export function laneAgentFailures(db: DbQueryClient) {
	const items = workItems;
	const failure = laneFailureTable(db);
	return sql<number>`${db
		.select({ count: count() })
		.from(failure)
		.where(
			and(
				eq(failure.orgId, items.orgId),
				eq(failure.workItemId, items.id),
				eq(failure.outcome, "failed").inlineParams(),
				eq(
					jsonRead(failure.metadata, ["dispatchVersion"], "number"),
					items.version,
				),
				sql`${jsonRead(failure.metadata, ["failureSource"])} = 'agent'`,
				not(laneEnvironmentFailure(db, failure.metadata)),
			),
		)}`;
}

// A legacy runner hold advanced the Work version without changing the task.
// Its release carries forward the previous version's failures and grants.
function laneRetryVersionMatches(db: object, version: SQL) {
	const items = workItems;
	return sql`(${version} = ${items.version} OR (
		${version} = ${items.version} - 1
		AND ${jsonRead(items.metadata, ["retryHoldReleasedAtVersion"], "number")} = ${items.version}
	))`;
}

export function laneRetryGrants(db: DbQueryClient) {
	const items = workItems;
	const grant = alias(workEvents, "grant_event");
	return sql<number>`${db
		.select({ count: count() })
		.from(grant)
		.where(
			and(
				eq(grant.orgId, items.orgId),
				eq(grant.workItemId, items.id),
				eq(grant.eventType, "lane.attempt_granted").inlineParams(),
				laneRetryVersionMatches(
					db,
					jsonRead(grant.payload, ["workItemVersion"], "number"),
				),
			),
		)}`;
}

export function externalLane(db: object) {
	const items = workItems;
	return sql`(${items.executorType} = 'external_agent' AND ${items.dispatchState} IS NOT NULL)`;
}

function laneFailureScope(
	db: DbQueryClient,
	failure: ReturnType<typeof laneFailureTable>,
	now?: string,
) {
	const items = workItems;
	const admission = alias(workAdmissions, "admission");
	return {
		admission,
		matchAdmission: and(
			eq(admission.id, failure.admissionId),
			eq(admission.orgId, failure.orgId),
			eq(admission.workItemId, failure.workItemId),
		),
		predicate: and(
			eq(failure.orgId, items.orgId),
			eq(failure.workItemId, items.id),
			eq(failure.executorType, "external_agent").inlineParams(),
			laneRetryVersionMatches(
				db,
				sql`coalesce(${admission.workItemVersion}, ${jsonRead(failure.metadata, ["dispatchVersion"], "number")})`,
			),
			now
				? or(
						inArray(failure.outcome, [
							"failed",
							"rejected",
							"expired",
						]).inlineParams(),
						and(isNull(failure.outcome), lte(failure.expiresAt, now)),
					)
				: and(
						inArray(failure.outcome, ["failed", "rejected"]).inlineParams(),
						not(laneEnvironmentFailure(db, failure.metadata)),
					),
		),
	};
}

export function laneTaskFailures(db: DbQueryClient) {
	const failure = laneFailureTable(db);
	const { admission, matchAdmission, predicate } = laneFailureScope(
		db,
		failure,
	);
	return db
		.select({ count: count() })
		.from(failure)
		.leftJoin(admission, matchAdmission)
		.where(predicate);
}

export function laneLatestTaskFailure(db: DbQueryClient) {
	const failure = laneFailureTable(db);
	const { admission, matchAdmission, predicate } = laneFailureScope(
		db,
		failure,
	);
	const latest = db
		.select({ id: failure.id })
		.from(failure)
		.leftJoin(admission, matchAdmission)
		.where(predicate)
		.orderBy(desc(failure.attemptNumber))
		.limit(1);
	return sql<string | null>`CASE WHEN ${externalLane(db)} THEN ${latest} END`;
}

export function laneRetryBackoff(db: DbQueryClient, now: string) {
	const cutoff = (minutes: number) =>
		new Date(Date.parse(now) - minutes * 60_000).toISOString();
	const failure = laneFailureTable(db);
	const lastFailedAt = sql<
		string | null
	>`CASE WHEN ${failure.outcome} IS NULL OR (
		${failure.outcome} = 'expired' AND ${failure.expiresAt} < ${failure.finishedAt}
	) THEN ${failure.expiresAt} ELSE ${failure.finishedAt} END`;
	const { admission, matchAdmission, predicate } = laneFailureScope(
		db,
		failure,
		now,
	);
	const retry = db
		.select({
			cause: laneFailureCause(db, failure).as("cause"),
			failedAt: lastFailedAt.as("failed_at"),
			attemptNumber: failure.attemptNumber,
		})
		.from(failure)
		.leftJoin(admission, matchAdmission)
		.where(predicate)
		.as("retry");
	const items = workItems;
	const grant = alias(workEvents, "retry_grant");
	const manualGrant = exists(
		db
			.select({ one: sql`1` })
			.from(grant)
			.where(
				and(
					eq(grant.orgId, items.orgId),
					eq(grant.workItemId, items.id),
					eq(grant.attemptId, laneLatestTaskFailure(db)),
					eq(grant.eventType, "lane.attempt_granted").inlineParams(),
					inArray(grant.actorType, ["user", "tedi"]).inlineParams(),
					laneRetryVersionMatches(
						db,
						jsonRead(grant.payload, ["workItemVersion"], "number"),
					),
				),
			),
	);
	// The last cause determines the wait. An unrelated failure doesn't inherit
	// the longer delay of a different cause. A first quota refusal can fail over
	// immediately; the runner already cools down the refused provider.
	// A person's explicit retry clears the cooldown for that task failure.
	const backoff = db
		.select({
			reason: sql`CASE WHEN max(${retry.failedAt}) > CASE
			WHEN ${count()} = 1 AND ${retry.cause} = 'provider_quota' THEN ${now}
			WHEN ${count()} = 1 THEN ${cutoff(5)}
			WHEN ${count()} = 2 THEN ${cutoff(20)}
			ELSE ${cutoff(60)} END
		AND NOT (${retry.cause} = 'task' AND ${manualGrant})
		THEN 'Lane retry backoff is active after an Attempt failed (' || ${retry.cause} || ').' END`,
		})
		.from(retry)
		.groupBy(retry.cause)
		.orderBy(desc(max(retry.attemptNumber)))
		.limit(1);
	// No cause can hold Work for more than an hour. Avoid classifying historical
	// attempts (including their JSON evidence) unless one could still hold it.
	const recentFailure = db
		.select({ one: sql`1` })
		.from(failure)
		.where(
			and(
				eq(failure.orgId, items.orgId),
				eq(failure.workItemId, items.id),
				eq(failure.executorType, "external_agent"),
				or(
					inArray(failure.outcome, ["failed", "rejected", "expired"]),
					and(isNull(failure.outcome), lte(failure.expiresAt, now)),
				),
				gt(lastFailedAt, cutoff(60)),
			),
		);
	return sql<
		string | null
	>`CASE WHEN ${externalLane(db)} AND ${exists(recentFailure)} THEN ${backoff} END`;
}
