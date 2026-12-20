import {
	and,
	count,
	eq,
	inArray,
	isNull,
	notInArray,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead, jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workItems as d1WorkItems,
	type WorkItem,
} from "../../schema/work-items";
import {
	externalLane,
	laneAgentFailures,
	laneDispatchHasNoSettledResult,
	laneEnvironmentFailure,
	laneLatestTaskFailure,
	laneRetryBackoff,
	laneRetryGrants,
	laneTaskFailures,
} from "./lane-retry-predicates";

// Preserve the lane predicates used by existing attempt-limit callers.
export {
	laneAgentFailures,
	laneDispatchHasNoSettledResult,
	laneEnvironmentFailure,
	laneLatestTaskFailure,
	laneRetryBackoff,
	laneRetryGrants,
};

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
					THEN ${laneTaskFailures(db)}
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
