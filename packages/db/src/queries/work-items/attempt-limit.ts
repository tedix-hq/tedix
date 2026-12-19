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
	notInArray,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAdmissions as d1WorkAdmissions } from "../../schema/work-factory";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workItems as d1WorkItems,
	type WorkItem,
} from "../../schema/work-items";

/** A successful run of this Work version must be closed or explicitly revised. */
export function laneDispatchHasNoSettledResult(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const result = alias(attempts, "result");
	const newer = alias(attempts, "newer");
	const admission = alias(coreTable(db, d1WorkAdmissions), "admission");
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
					sql`coalesce(${jsonRead(db, workItems.metadata, ["decisionContinuation", "at"])}, '') <= coalesce(${result.finishedAt}, '')`,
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
	return sql`coalesce(${jsonRead(db, metadata, ["routing", "capacityRefused"], "boolean")} = true, false)`;
}

export function laneEnvironmentFailure(db: object, metadata: SQLWrapper) {
	return sql`coalesce(${jsonRead(db, metadata, ["failureClass"])}, '') = 'environment'
		OR coalesce(${jsonRead(db, metadata, ["failureSource"])}, '') IN ('runner', 'tedix')
		OR ${quotaRefusal(db, metadata)}`;
}

// Expiry is authoritative even if the runner disappeared without writing a receipt.
// Older runners already wrote a source and step for failures they could attribute.
function laneFailureCause(
	db: object,
	failure: ReturnType<typeof laneFailureTable>,
) {
	const { metadata, outcome } = failure;
	const source = jsonRead(db, metadata, ["failureSource"]);
	return sql`CASE
		WHEN ${outcome} IS NULL OR ${outcome} = 'expired' THEN 'lease_expired'
		WHEN ${quotaRefusal(db, metadata)} THEN 'provider_quota'
		WHEN ${jsonRead(db, metadata, ["failureClass"])} = 'environment'
			OR ${source} IN ('runner', 'tedix') THEN coalesce(
			nullif(${jsonRead(db, metadata, ["failureCategory"])}, 'runner_error'),
			${jsonRead(db, metadata, ["failureStep"])}, ${source}, 'environment')
		ELSE 'task'
	END`;
}

function laneFailureTable(db: DbQueryClient) {
	return alias(coreTable(db, d1WorkAttempts), "failure");
}

export function laneAgentFailures(db: DbQueryClient) {
	const items = coreTable(db, d1WorkItems);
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
					jsonRead(db, failure.metadata, ["dispatchVersion"], "number"),
					items.version,
				),
				sql`${jsonRead(db, failure.metadata, ["failureSource"])} = 'agent'`,
				not(laneEnvironmentFailure(db, failure.metadata)),
			),
		)}`;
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

export function laneRetryGrants(db: DbQueryClient) {
	const items = coreTable(db, d1WorkItems);
	const grant = alias(coreTable(db, d1WorkEvents), "grant_event");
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
					jsonRead(db, grant.payload, ["workItemVersion"], "number"),
				),
			),
		)}`;
}

function externalLane(db: object) {
	const items = coreTable(db, d1WorkItems);
	return sql`(${items.executorType} = 'external_agent' AND ${items.dispatchState} IS NOT NULL)`;
}

function laneFailureScope(
	db: DbQueryClient,
	failure: ReturnType<typeof laneFailureTable>,
	now?: string,
) {
	const items = coreTable(db, d1WorkItems);
	const admission = alias(coreTable(db, d1WorkAdmissions), "admission");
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
				sql`coalesce(${admission.workItemVersion}, ${jsonRead(db, failure.metadata, ["dispatchVersion"], "number")})`,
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
	const items = coreTable(db, d1WorkItems);
	const grant = alias(coreTable(db, d1WorkEvents), "retry_grant");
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
						jsonRead(db, grant.payload, ["workItemVersion"], "number"),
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
	return sql<string | null>`CASE WHEN ${externalLane(db)} THEN ${backoff} END`;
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
export function workAttemptLimitAvailable(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const failure = laneFailureTable(db);
	const { admission, matchAdmission, predicate } = laneFailureScope(
		db,
		failure,
	);
	const taskFailures = db
		.select({ count: count() })
		.from(failure)
		.leftJoin(admission, matchAdmission)
		.where(predicate);
	const prior = alias(attempts, "prior");
	const priorAttempts = db
		.select({ count: count() })
		.from(prior)
		.where(
			and(
				eq(prior.orgId, workItems.orgId),
				eq(prior.workItemId, workItems.id),
				or(
					isNull(prior.outcome),
					notInArray(prior.outcome, [
						"cancelled",
						"rejected",
						"waiting_on_user",
					]).inlineParams(),
				),
			),
		);
	const grants = alias(coreTable(db, d1WorkEvents), "grants");
	const extraAttempts = db
		.select({ count: count() })
		.from(grants)
		.where(
			and(
				eq(grants.orgId, workItems.orgId),
				eq(grants.workItemId, workItems.id),
				inArray(grants.eventType, [
					"lane.attempt_granted",
					"work.hand_in_sent_back",
				]).inlineParams(),
			),
		);
	const factoryPrior = alias(attempts, "factory_prior");
	const factoryAttempts = db
		.select({ count: count() })
		.from(factoryPrior)
		.where(
			and(
				eq(factoryPrior.orgId, workItems.orgId),
				eq(factoryPrior.workItemId, workItems.id),
			),
		);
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
					THEN ${taskFailures}
					ELSE ${laneAgentFailures(db)} END <
					COALESCE(${workItems.maxAttempts}, ${jsonRead(db, workItems.metadata, ["laneExecution", "maxAttempts"], "number")}, 2)
					+ ${laneRetryGrants(db)}
			ELSE ${workItems.maxAttempts} IS NULL OR (
				${integerLimit}
				AND ${workItems.maxAttempts} BETWEEN 1 AND 20
				AND ${priorAttempts} < ${workItems.maxAttempts} + ${extraAttempts}
			) END
		)) OR (
			${jsonType(db, workItems.metadata, ["factoryCycle"])} = 'object'
			AND ${integerLimit}
			AND ${workItems.maxAttempts} BETWEEN 1 AND 5
			AND ${factoryAttempts} < ${workItems.maxAttempts}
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
