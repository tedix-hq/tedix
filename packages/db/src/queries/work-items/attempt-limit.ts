import { sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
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
 * runner marks that Attempt's routing; it spends no retry allowance and starts
 * no retry delay, so the Work restarts at once on another provider.
 */
function notQuotaRefusal(db: object) {
	return sql`coalesce(${jsonRead(db, sql`failure.metadata`, ["routing", "capacityRefused"], "boolean")}, ${booleanValue(db, false)}) = ${booleanValue(db, false)}`;
}

export function laneAgentFailures(db: object) {
	const items = coreTable(db, d1WorkItems);
	return sql<number>`${sql`(SELECT count(*) FROM work_attempts AS failure
		WHERE failure.org_id = ${items.orgId} AND failure.work_item_id = ${items.id}
		AND failure.outcome = 'failed'
		AND ${jsonRead(db, sql`failure.metadata`, ["dispatchVersion"], "number")} = ${items.version}
		AND ${jsonRead(db, sql`failure.metadata`, ["failureSource"])} = 'agent'
		AND ${notQuotaRefusal(db)})`}`;
}

export function laneRetryGrants(db: object) {
	const items = coreTable(db, d1WorkItems);
	return sql<number>`${sql`(SELECT count(*) FROM work_events AS grant_event
		WHERE grant_event.org_id = ${items.orgId} AND grant_event.work_item_id = ${items.id}
		AND grant_event.event_type = 'lane.attempt_granted'
		AND ${jsonRead(db, sql`grant_event.payload`, ["workItemVersion"], "number")} = ${items.version})`}`;
}

function externalLane(db: object) {
	const items = coreTable(db, d1WorkItems);
	return sql`(${items.executorType} = 'external_agent' AND ${items.dispatchState} IS NOT NULL)`;
}

function laneNoProgressAttempts(db: object, now?: string) {
	const items = coreTable(db, d1WorkItems);
	return sql`FROM work_attempts AS failure
		LEFT JOIN work_admissions AS admission ON admission.id = failure.admission_id
			AND admission.org_id = failure.org_id AND admission.work_item_id = failure.work_item_id
		WHERE failure.org_id = ${items.orgId} AND failure.work_item_id = ${items.id}
		AND failure.executor_type = 'external_agent'
		AND ${notQuotaRefusal(db)}
		AND coalesce(admission.work_item_version, ${jsonRead(db, sql`failure.metadata`, ["dispatchVersion"], "number")}) = ${items.version}
		AND (failure.outcome IN ('failed', 'rejected', 'expired')
			${now ? sql`OR (failure.outcome IS NULL AND failure.expires_at <= ${now})` : sql.empty()})`;
}

export function laneRetryBackoff(db: object, now: string) {
	const cutoff = (minutes: number) =>
		new Date(Date.parse(now) - minutes * 60_000).toISOString();
	const lastFailedAt = sql`CASE WHEN failure.outcome IS NULL OR failure.outcome = 'expired'
		THEN coalesce(failure.expires_at, failure.finished_at) ELSE failure.finished_at END`;
	return sql<string | null>`${sql`CASE WHEN ${externalLane(db)} AND EXISTS (
		SELECT max(${lastFailedAt}) ${laneNoProgressAttempts(db, now)}
		HAVING max(${lastFailedAt}) > CASE count(*) WHEN 1 THEN ${cutoff(5)}
			WHEN 2 THEN ${cutoff(20)} ELSE ${cutoff(60)} END
	) THEN 'Lane retry backoff is active after a no-progress Attempt on this Work version.' END`}`;
}

/**
 * Shared by readiness, admission preview and the atomic Attempt INSERT.
 * External lanes count no-progress Attempts on the current Work version,
 * including elapsed leases. Other ordinary Work excludes cancellations and rejected verdicts from maxAttempts,
 * preserving the retry allowance for repaired revisions. Incomplete rejected
 * runs instead count toward workDeferralWait's consecutive-failure backoff;
 * policy-managed lanes also block revision-stamped rejected verdicts.
 * Factory Work counts every Attempt against its cycle cap.
 */
export function workAttemptLimitAvailable(db: object, now?: string) {
	const workItems = coreTable(db, d1WorkItems);
	const integerLimit =
		coreStore(db) === "postgres"
			? sql`true`
			: sql`typeof(${workItems.maxAttempts}) = 'integer'`;
	// Nest the expression so SELECT projections preserve correlated outer columns.
	return sql<boolean>`${sql`(
		(${jsonType(db, workItems.metadata, ["factoryCycle"])} IS NULL AND (
			CASE WHEN ${externalLane(db)}
				OR ${jsonType(db, workItems.metadata, ["laneExecution"])} = 'object'
			THEN
				(${workItems.maxAttempts} IS NULL OR (${integerLimit} AND ${workItems.maxAttempts} BETWEEN 1 AND 20))
				AND CASE WHEN ${externalLane(db)}
					THEN (SELECT count(*) ${laneNoProgressAttempts(db, now)})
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
						AND grants.event_type = 'lane.attempt_granted')
			) END
		)) OR (
			${jsonType(db, workItems.metadata, ["factoryCycle"])} = 'object'
			AND ${integerLimit}
			AND ${workItems.maxAttempts} BETWEEN 1 AND 5
			AND (SELECT COUNT(*) FROM work_attempts AS factory_prior
				WHERE factory_prior.org_id = ${workItems.orgId}
				AND factory_prior.work_item_id = ${workItems.id})
			< ${workItems.maxAttempts}
		))`}`;
}

export function workAttemptLimitReason(
	item: Pick<
		WorkItem,
		"id" | "maxAttempts" | "metadata" | "executorType" | "dispatchState"
	>,
) {
	const factory = item.metadata?.factoryCycle !== undefined;
	const cap = item.maxAttempts;
	if (
		(cap !== null &&
			(!Number.isInteger(cap) || cap < 1 || cap > (factory ? 5 : 20))) ||
		(factory && cap === null)
	)
		return "Invalid Attempt retry limit; the owner must set a valid maxAttempts in the Work specification.";
	if (
		!factory &&
		item.executorType === "external_agent" &&
		item.dispatchState !== null
	)
		return `Lane held after exhausting its Attempt limit on this Work version without a settled result. Review the latest Attempt before revising the Work or granting one extra Attempt with work attempt-grant ${item.id}.`;
	return factory
		? "Factory Attempt retry limit exhausted; the owner must create replacement factory Work."
		: `Attempt retry limit${cap === null ? "" : ` (${cap})`} exhausted; the owner must grant one extra Attempt with work attempt-grant ${item.id}.`;
}
