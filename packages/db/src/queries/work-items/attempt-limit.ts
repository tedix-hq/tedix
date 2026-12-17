import { sql, type SQL } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import {
	workItems as d1WorkItems,
	type WorkItem,
} from "../../schema/work-items";

/** A successful run of this Work version must be closed or explicitly revised. */
export function laneDispatchHasNoSettledResult(db: object) {
	const workItems = coreTable(db, d1WorkItems);
	return sql<boolean>`${sql`NOT EXISTS (
		SELECT 1 FROM work_attempts AS result
		JOIN work_admissions AS admission ON admission.id = result.admission_id
			AND admission.org_id = result.org_id AND admission.work_item_id = result.work_item_id
		WHERE result.org_id = ${workItems.orgId} AND result.work_item_id = ${workItems.id}
			AND result.outcome IN ('succeeded', 'landed_unverified')
			AND admission.decision = 'admitted'
			AND admission.work_item_version = ${workItems.version}
			AND admission.admission_spec_revision = ${workItems.admissionSpecRevision}
			AND coalesce(${jsonRead(db, workItems.metadata, ["decisionContinuation", "at"])}, '') <= coalesce(result.finished_at, '')
			AND NOT EXISTS (SELECT 1 FROM work_attempts AS newer
				WHERE newer.org_id = result.org_id AND newer.work_item_id = result.work_item_id
				AND newer.attempt_number > result.attempt_number)
	)`}`;
}

/**
 * A provider's exhausted quota refused the run before the Work was tried. The
 * runner marks that Attempt's routing so it spends no retry allowance.
 */
function quotaRefusal(db: object, metadata: SQL) {
	return sql`coalesce(${jsonRead(db, metadata, ["routing", "capacityRefused"], "boolean")} = true, false)`;
}

export function laneEnvironmentFailure(db: object, metadata: SQL) {
	return sql`coalesce(${jsonRead(db, metadata, ["failureClass"])}, '') = 'environment'
		OR coalesce(${jsonRead(db, metadata, ["failureSource"])}, '') IN ('runner', 'tedix')
		OR ${quotaRefusal(db, metadata)}`;
}

// Expiry is authoritative even if the runner disappeared without writing a receipt.
// Older runners already wrote a source and step for failures they could attribute.
function laneFailureCause(db: object) {
	const metadata = sql`failure.metadata`;
	const source = jsonRead(db, metadata, ["failureSource"]);
	return sql`CASE
		WHEN failure.outcome IS NULL OR failure.outcome = 'expired' THEN 'lease_expired'
		WHEN ${quotaRefusal(db, metadata)} THEN 'provider_quota'
		WHEN ${jsonRead(db, metadata, ["failureClass"])} = 'environment'
			OR ${source} IN ('runner', 'tedix') THEN coalesce(
			nullif(${jsonRead(db, metadata, ["failureCategory"])}, 'runner_error'),
			${jsonRead(db, metadata, ["failureStep"])}, ${source}, 'environment')
		ELSE 'task'
	END`;
}

export function laneAgentFailures(db: object) {
	const items = coreTable(db, d1WorkItems);
	return sql<number>`${sql`(SELECT count(*) FROM work_attempts AS failure
		WHERE failure.org_id = ${items.orgId} AND failure.work_item_id = ${items.id}
		AND failure.outcome = 'failed'
		AND ${jsonRead(db, sql`failure.metadata`, ["dispatchVersion"], "number")} = ${items.version}
		AND ${jsonRead(db, sql`failure.metadata`, ["failureSource"])} = 'agent'
		AND NOT (${laneEnvironmentFailure(db, sql`failure.metadata`)}))`}`;
}

// A legacy runner hold advanced the Work version without changing the task.
// Its release carries forward the previous version's failures and grants.
function laneRetryVersionMatches(db: object, version: SQL) {
	const items = coreTable(db, d1WorkItems);
	return sql`(${version} = ${items.version} OR (
		${version} = ${items.version} - 1
		AND ${jsonRead(db, items.metadata, ["retryHoldReleasedAtVersion"], "number")} = ${items.version}
	))`;
}

export function laneRetryGrants(db: object) {
	const items = coreTable(db, d1WorkItems);
	return sql<number>`${sql`(SELECT count(*) FROM work_events AS grant_event
		WHERE grant_event.org_id = ${items.orgId} AND grant_event.work_item_id = ${items.id}
		AND grant_event.event_type = 'lane.attempt_granted'
		AND ${laneRetryVersionMatches(db, jsonRead(db, sql`grant_event.payload`, ["workItemVersion"], "number"))})`}`;
}

function externalLane(db: object) {
	const items = coreTable(db, d1WorkItems);
	return sql`(${items.executorType} = 'external_agent' AND ${items.dispatchState} IS NOT NULL)`;
}

function laneFailedAttempts(db: object, now?: string) {
	const items = coreTable(db, d1WorkItems);
	return sql`FROM work_attempts AS failure
		LEFT JOIN work_admissions AS admission ON admission.id = failure.admission_id
			AND admission.org_id = failure.org_id AND admission.work_item_id = failure.work_item_id
		WHERE failure.org_id = ${items.orgId} AND failure.work_item_id = ${items.id}
		AND failure.executor_type = 'external_agent'
		AND ${laneRetryVersionMatches(db, sql`coalesce(admission.work_item_version, ${jsonRead(db, sql`failure.metadata`, ["dispatchVersion"], "number")})`)}
		AND (failure.outcome IN ('failed', 'rejected', 'expired')
			${now ? sql`OR (failure.outcome IS NULL AND failure.expires_at <= ${now})` : sql.empty()})`;
}

function laneTaskFailures(db: object) {
	return sql`${laneFailedAttempts(db)} AND failure.outcome IN ('failed', 'rejected')
		AND NOT (${laneEnvironmentFailure(db, sql`failure.metadata`)})`;
}

export function laneLatestTaskFailure(db: object) {
	return sql<string | null>`${sql`CASE WHEN ${externalLane(db)} THEN (
		SELECT failure.id ${laneTaskFailures(db)}
		ORDER BY failure.attempt_number DESC LIMIT 1
	) END`}`;
}

export function laneRetryBackoff(db: object, now: string) {
	const cutoff = (minutes: number) =>
		new Date(Date.parse(now) - minutes * 60_000).toISOString();
	const lastFailedAt = sql`CASE WHEN failure.outcome IS NULL OR (
		failure.outcome = 'expired' AND failure.expires_at < failure.finished_at
	) THEN failure.expires_at ELSE failure.finished_at END`;
	const items = coreTable(db, d1WorkItems);
	// The last cause determines the wait. An unrelated failure doesn't inherit
	// the longer delay of a different cause. A first quota refusal can fail over
	// immediately; the runner already cools down the refused provider.
	// A person's explicit retry clears the cooldown for that task failure.
	return sql<string | null>`${sql`CASE WHEN ${externalLane(db)} THEN (
		SELECT CASE WHEN max(retry.failed_at) > CASE
			WHEN count(*) = 1 AND retry.cause = 'provider_quota' THEN ${now}
			WHEN count(*) = 1 THEN ${cutoff(5)}
			WHEN count(*) = 2 THEN ${cutoff(20)}
			ELSE ${cutoff(60)} END
		AND NOT (retry.cause = 'task' AND EXISTS (
			SELECT 1 FROM work_events AS retry_grant
			WHERE retry_grant.org_id = ${items.orgId} AND retry_grant.work_item_id = ${items.id}
			AND retry_grant.attempt_id = ${laneLatestTaskFailure(db)}
			AND retry_grant.event_type = 'lane.attempt_granted' AND retry_grant.actor_type IN ('user', 'tedi')
			AND ${laneRetryVersionMatches(db, jsonRead(db, sql`retry_grant.payload`, ["workItemVersion"], "number"))}
		))
		THEN 'Lane retry backoff is active after an Attempt failed (' || retry.cause || ').' END
		FROM (
			SELECT ${laneFailureCause(db)} AS cause, ${lastFailedAt} AS failed_at,
				failure.attempt_number ${laneFailedAttempts(db, now)}
		) retry
		GROUP BY retry.cause
		ORDER BY max(retry.attempt_number) DESC LIMIT 1
	) END`}`;
}

/**
 * Shared by readiness, admission preview and the atomic Attempt INSERT.
 * External lanes count task failures on the current Work version.
 * Other ordinary Work excludes cancellations and rejected verdicts from maxAttempts,
 * and each reviewer send-back allows one more run,
 * preserving the retry allowance for repaired revisions. Incomplete rejected
 * runs instead count toward workDeferralWait's consecutive-failure backoff;
 * policy-managed lanes also block revision-stamped rejected verdicts.
 * Factory Work counts every Attempt against its cycle cap.
 */
export function workAttemptLimitAvailable(db: object) {
	const workItems = coreTable(db, d1WorkItems);
	const integerLimit =
		coreStore(db) === "postgres"
			? sql`true`
			: sql`typeof(${workItems.maxAttempts}) = 'integer'`;
	// Nest the expression so SELECT projections preserve correlated outer columns.
	// A missing factory cycle can yield SQL NULL. Return false for both the
	// readiness read and write predicates that negate this check.
	return sql<boolean>`${sql`coalesce((
		(${jsonType(db, workItems.metadata, ["factoryCycle"])} IS NULL AND (
			CASE WHEN ${externalLane(db)}
				OR ${jsonType(db, workItems.metadata, ["laneExecution"])} = 'object'
			THEN
				(${workItems.maxAttempts} IS NULL OR (${integerLimit} AND ${workItems.maxAttempts} BETWEEN 1 AND 20))
				AND CASE WHEN ${externalLane(db)}
					THEN (SELECT count(*) ${laneTaskFailures(db)})
					ELSE ${laneAgentFailures(db)} END <
					COALESCE(${workItems.maxAttempts}, ${jsonRead(db, workItems.metadata, ["laneExecution", "maxAttempts"], "number")}, 2)
					+ ${laneRetryGrants(db)}
			ELSE ${workItems.maxAttempts} IS NULL OR (
				${integerLimit}
				AND ${workItems.maxAttempts} BETWEEN 1 AND 20
				AND (SELECT COUNT(*) FROM work_attempts AS prior
					WHERE prior.org_id = ${workItems.orgId}
					AND prior.work_item_id = ${workItems.id}
					AND (prior.outcome IS NULL OR prior.outcome NOT IN ('cancelled','rejected','waiting_on_user')))
					< ${workItems.maxAttempts} + (SELECT COUNT(*) FROM work_events AS grants
						WHERE grants.org_id = ${workItems.orgId}
						AND grants.work_item_id = ${workItems.id}
						AND grants.event_type IN ('lane.attempt_granted', 'work.hand_in_sent_back'))
			) END
		)) OR (
			${jsonType(db, workItems.metadata, ["factoryCycle"])} = 'object'
			AND ${integerLimit}
			AND ${workItems.maxAttempts} BETWEEN 1 AND 5
			AND (SELECT COUNT(*) FROM work_attempts AS factory_prior
				WHERE factory_prior.org_id = ${workItems.orgId}
				AND factory_prior.work_item_id = ${workItems.id})
			< ${workItems.maxAttempts}
		)), false)`}`;
}

export function workAttemptLimitReason(
	item: Pick<
		WorkItem,
		"id" | "maxAttempts" | "metadata" | "executorType" | "dispatchState"
	>,
	latestTaskFailureId?: string | null,
) {
	const factory = item.metadata?.factoryCycle !== undefined;
	const cap = item.maxAttempts;
	if (
		(cap !== null &&
			(!Number.isInteger(cap) || cap < 1 || cap > (factory ? 5 : 20))) ||
		(factory && cap === null)
	)
		return `Invalid Attempt retry limit; the owner must set maxAttempts to a whole number from 1 to ${factory ? 5 : 20} in the Work specification.`;
	if (
		!factory &&
		item.executorType === "external_agent" &&
		item.dispatchState !== null
	)
		return laneTaskFailureHold(item.id, latestTaskFailureId);
	return factory
		? "Factory Attempt retry limit exhausted; the owner must create replacement factory Work."
		: `Attempt retry limit${cap === null ? "" : ` (${cap})`} exhausted; the owner must grant one extra Attempt with tedix work attempt-grant ${item.id}.`;
}

export function laneTaskFailureHold(
	workItemId: string,
	latestTaskFailureId?: string | null,
) {
	const evidence = latestTaskFailureId
		? `Attempt ${latestTaskFailureId}`
		: `the failed Attempts on Work ${workItemId}`;
	return `Lane held after exhausting its task failure limit on this Work version. Evidence: ${evidence}. Decision needed: should the owner authorize one more run of this Work version?`;
}
