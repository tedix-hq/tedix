import { sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts, workEvents, workItems } from "../../schema/work-items";

export const WAITING_FOR_CHILDREN_DETAIL = "Waiting for its children";

/**
 * Parent links also group independently runnable Work. Only wait when the
 * parent is marked as an umbrella or its acceptance outcome refers to children.
 * Independent Checks have their own readiness gate.
 */
export function workWaitsForChildren(
	db: DbQueryClient,
	parent: Pick<
		typeof workItems,
		"id" | "orgId" | "acceptanceContract" | "metadata" | "description"
	>,
) {
	const items = coreTable(db, workItems);
	const postgres = coreStore(db) === "postgres";
	const outcome = sql`lower(coalesce(${jsonRead(db, parent.acceptanceContract, ["doneLooksLike"])}, ''))`;
	const quote = postgres ? sql`chr(34)` : sql`char(34)`;
	const wordsIn = (text: SQL) =>
		["\n", "\t", ".", ",", ":", ";", "(", ")", "/", "-", "`"].reduce(
			(words, separator) => sql`replace(${words}, ${separator}, ' ')`,
			sql`replace(${text}, ${quote}, ' ')`,
		);
	const words = sql`' ' || ${wordsIn(outcome)} || ' '`;
	const childTitle = sql`trim(${wordsIn(sql`lower(child.title)`)})`;
	const contains = (text: SQL, term: SQL) =>
		postgres
			? sql`strpos(${text}, ${term}) > 0`
			: sql`instr(${text}, ${term}) > 0`;
	const description = sql`lower(ltrim(coalesce(${parent.description}, '')))`;
	return sql<boolean>`${sql`EXISTS (
		SELECT 1 FROM ${items} child
		WHERE child.parent_work_item_id = ${parent.id}
			AND child.org_id = ${parent.orgId}
			AND child.disposition NOT IN ('completed', 'cancelled')
			AND child.review_of_work_item_id IS NULL
			AND (
				(${jsonType(db, parent.metadata, ["umbrella"])} = 'boolean'
					AND ${jsonRead(db, parent.metadata, ["umbrella"], "boolean")} = TRUE)
				OR ${description} LIKE 'epic.%'
				OR ${description} LIKE 'epic:%'
				OR ${description} LIKE 'umbrella.%'
				OR ${description} LIKE 'umbrella:%'
				OR ${words} LIKE '% children %'
				OR ${words} LIKE '% each child %'
				OR ${words} LIKE '% every child %'
				OR ${words} LIKE '% all child %'
				OR ${words} LIKE '% subtasks %'
				OR ${contains(outcome, sql`lower(child.id)`)}
				OR (length(child.id) = 36 AND ${contains(outcome, sql`lower(substr(child.id, 1, 8))`)})
				OR (${childTitle} <> '' AND ${contains(words, sql`' ' || ${childTitle} || ' '`)})
			)
	)`}`
		.inlineParams()
		.mapWith(Boolean);
}

/** Keep this predicate in sync with the D1 and Postgres admission guards. */
export function landedAndUnverified(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql`COALESCE(${latestMainLanding(db, orgId, workItemId, (unverified) => unverified)}, ${booleanValue(db, false)})`;
}

/**
 * Whether the Work's own landed, unconfirmed result keeps runners from
 * starting it again. Unlike `landedAndUnverified`, which decides what the
 * landing releases for dependents, this hold ends when a person asks for
 * another run after the landing; the runner list and readiness both read it.
 */
export function landedResultHolds(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql`COALESCE(${latestMainLanding(
		db,
		orgId,
		workItemId,
		(unverified) =>
			sql`(${unverified} AND NOT ${runRequestedAfterLanding(db)})`,
	)}, ${booleanValue(db, false)})`;
}

/** The Attempt behind `landedResultHolds`, or NULL when it does not hold. */
export function heldLandingAttemptId(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql<string | null>`${latestMainLanding(
		db,
		orgId,
		workItemId,
		(unverified) =>
			sql`CASE WHEN ${unverified} AND NOT ${runRequestedAfterLanding(db)} THEN landing.id END`,
	)}`;
}

/**
 * A person asked for another run after the landing: they revised the Work to
 * a new admission revision, dispatched it again, or granted an Attempt. A
 * request counts only after the latest `work.completion_required`, so Work
 * that a passed Check left for its owner to complete stays held.
 */
function runRequestedAfterLanding(db: DbQueryClient) {
	const events = coreTable(db, workEvents);
	const payload = sql`request.payload`;
	return sql`EXISTS (
		SELECT 1 FROM ${events} request
		WHERE request.org_id = landing.org_id
			AND request.work_item_id = landing.work_item_id
			AND request.occurred_at > landing.finished_at
			AND (request.event_type = 'lane.attempt_granted' OR (
				request.event_type = 'work.specification_updated'
				AND request.actor_type = 'user'
				AND (COALESCE(${jsonRead(db, payload, ["ownerStarted"], "boolean")} = true, false)
					OR ${jsonType(db, payload, ["planningApproval"])} IS NULL)
			))
			AND NOT EXISTS (
				SELECT 1 FROM ${events} closeout
				WHERE closeout.org_id = request.org_id
					AND closeout.work_item_id = request.work_item_id
					AND closeout.event_type = 'work.completion_required'
					AND closeout.occurred_at >= request.occurred_at
			)
	)`;
}

/** When the Attempt behind `landedResultHolds` finished, or NULL. */
export function heldLandingFinishedAt(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql<string | null>`${latestMainLanding(
		db,
		orgId,
		workItemId,
		(unverified) =>
			sql`CASE WHEN ${unverified} AND NOT ${runRequestedAfterLanding(db)} THEN landing.finished_at END`,
	)}`;
}

/** Whether the latest landing on main was refuted by its own verification. */
export function latestLandingRefuted(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql`COALESCE(${latestMainLanding(
		db,
		orgId,
		workItemId,
		() => sql`landing.outcome = 'rejected'`,
	)}, ${booleanValue(db, false)})`;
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

function mainSettlement(db: DbQueryClient, metadata: SQLWrapper) {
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
