import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts, workEvents, workItems } from "../../schema/work-items";

/** Keep this predicate in sync with the D1 and Postgres admission guards. */
export function landedAndUnverified(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql`COALESCE(${latestMainLanding(db, orgId, workItemId, (unverified) => unverified)}, ${booleanValue(db, false)})`;
}

/** The Attempt behind `landedAndUnverified`, or NULL when it does not hold. */
export function unverifiedLandingAttemptId(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql<string | null>`${latestMainLanding(
		db,
		orgId,
		workItemId,
		(unverified) => sql`CASE WHEN ${unverified} THEN landing.id END`,
	)}`;
}

function latestMainLanding(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
	project: (unverified: SQL) => SQL,
) {
	const attempts = coreTable(db, workAttempts);
	const events = coreTable(db, workEvents);
	const metadata = sql`landing.metadata`;
	const unverified = sql`landing.outcome = 'landed_unverified' AND NOT EXISTS (
			SELECT 1 FROM ${events} decision
			WHERE decision.attempt_id = landing.id
				AND decision.event_type = 'work.hand_in_sent_back'
		)`;
	return sql`(
		SELECT ${project(unverified)}
		FROM ${attempts} landing
		WHERE landing.org_id = ${orgId} AND landing.work_item_id = ${workItemId}
			AND landing.finished_at IS NOT NULL
			AND ${mainSettlement(db, metadata)}
			AND (landing.outcome = 'landed_unverified' OR (
				landing.outcome = 'rejected'
				AND ${jsonRead(db, metadata, ["failureCategory"])} = 'acceptance_failed'
			))
		ORDER BY landing.attempt_number DESC LIMIT 1
	)`;
}

export function mainSettlement(db: DbQueryClient, metadata: SQLWrapper) {
	return sql`${jsonRead(db, metadata, ["settlement", "mode"])}
		IN ('commit', 'existing_commits', 'repository_commit', 'verified_existing')`;
}

/**
 * Whether the blocker still holds this `blocks` edge. A handed-in blocker that
 * does not require approval releases its dependents while the independent
 * check runs; a landed-unverified blocker releases only ordinary dependents,
 * never an edge marked `requiresVerification` or high- and critical-risk Work.
 * Keep this predicate in sync with the D1 and Postgres admission guards.
 */
export function dependencyBlocks(
	db: DbQueryClient,
	edge: {
		orgId: SQLWrapper;
		fromId: SQLWrapper;
		toId: SQLWrapper;
		metadata: SQLWrapper;
	},
	blocker: {
		disposition: SQLWrapper;
		handedInAt: SQLWrapper;
		reviewPolicy: SQLWrapper;
	},
) {
	const items = coreTable(db, workItems);
	const requiresVerification =
		coreStore(db) === "postgres"
			? sql`${edge.metadata} @> '{"requiresVerification":true}'::jsonb`
			: sql`json_type(${edge.metadata}, '$.requiresVerification') = 'true'`;
	const landed = landedAndUnverified(db, edge.orgId, edge.fromId);
	return sql`${blocker.disposition} NOT IN ('completed','cancelled') AND (
		COALESCE(${requiresVerification}, ${booleanValue(db, false)})
		OR NOT (
			(${blocker.handedInAt} IS NOT NULL AND ${blocker.reviewPolicy} <> 'approval' AND NOT ${landed})
			OR (
				${landed}
				AND ${blocker.disposition} = 'accepted'
				AND (${blocker.handedInAt} IS NULL OR ${blocker.reviewPolicy} <> 'approval')
				AND EXISTS (
					SELECT 1 FROM ${items} dependent
					WHERE dependent.org_id = ${edge.orgId} AND dependent.id = ${edge.toId}
						AND dependent.risk_level IN ('low', 'medium')
				)
			)
		)
	)`;
}
