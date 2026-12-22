import { and, eq, inArray, isNotNull, notExists, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonType } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workInteractions as d1WorkInteractions } from "../../schema/work-interactions";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { workAttemptLimitAvailable } from "./attempt-limit";
import {
	laneDispatchHasNoSettledResult,
	laneLatestTaskFailure,
} from "./lane-retry-predicates";
import { LANE_ATTEMPT_GRANTED } from "./lane-verdict-hold-grants";

export const LANE_FAILURE_DECISION_SOURCE = "lane-failure-limit";

export const laneFailureDecisionId = (id: string, version: number) =>
	`lane-failure-decision:${id}:${version}`;

export function laneFailureRetry(db: DbQueryClient, now: string) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	return and(
		eq(items.disposition, "accepted"),
		eq(items.executorType, "external_agent"),
		eq(items.dispatchState, "ready"),
		eq(attempts.id, laneLatestTaskFailure(db)),
		inArray(attempts.outcome, ["failed", "rejected"]).inlineParams(),
		sql`${jsonType(db, items.metadata, ["factoryCycle"])} IS NULL`,
		sql`(${items.maxAttempts} IS NULL OR ${items.maxAttempts} BETWEEN 1 AND 20)`,
		sql`NOT ${workAttemptLimitAvailable(db)}`,
		laneDispatchHasNoSettledResult(db),
		sql`NOT EXISTS (
			SELECT 1 FROM work_attempts AS live
			WHERE live.org_id = ${items.orgId} AND live.work_item_id = ${items.id}
			AND live.outcome IS NULL AND live.expires_at > ${now}
		)`,
		sql`NOT EXISTS (
			SELECT 1 FROM work_events AS prior_grant
			WHERE prior_grant.org_id = ${items.orgId} AND prior_grant.attempt_id = ${attempts.id}
			AND prior_grant.event_type = ${LANE_ATTEMPT_GRANTED}
		)`,
	);
}

/** The inbox hides stale decisions immediately, even before the recovery job closes them. */
export function staleLaneFailureDecision(db: DbQueryClient, now: string) {
	const requests = coreTable(db, d1WorkInteractions);
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	return and(
		isNotNull(requests.source),
		eq(requests.source, LANE_FAILURE_DECISION_SOURCE).inlineParams(),
		eq(requests.creatorType, "system").inlineParams(),
		notExists(
			db
				.select({ one: sql`1` })
				.from(items)
				.innerJoin(
					attempts,
					and(
						eq(attempts.orgId, items.orgId),
						eq(attempts.workItemId, items.id),
					),
				)
				.where(
					and(
						eq(items.orgId, requests.orgId),
						eq(items.id, requests.workItemId),
						eq(items.accountableOwnerType, requests.targetType),
						eq(items.accountableOwnerId, requests.targetId),
						eq(
							requests.id,
							sql`'lane-failure-decision:' || ${items.id} || ':' || ${items.version}`,
						),
						laneFailureRetry(db, now),
					),
				),
		),
	)!;
}

export async function readLaneFailureRetry(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		workItemVersion: number;
		now: string;
	},
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const [retry] = await db
		.select({
			workItemVersion: items.version,
			attemptId: attempts.id,
			summary: attempts.summary,
		})
		.from(items)
		.innerJoin(
			attempts,
			and(eq(attempts.orgId, items.orgId), eq(attempts.workItemId, items.id)),
		)
		.where(
			and(
				eq(items.orgId, p.orgId),
				eq(items.id, p.workItemId),
				eq(items.version, p.workItemVersion),
				laneFailureRetry(db, p.now),
			),
		);
	return retry;
}
