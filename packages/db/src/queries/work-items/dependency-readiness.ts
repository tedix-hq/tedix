import {
	and,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	notExists,
	notInArray,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts } from "../../schema/work-attempts";
import { workEvents } from "../../schema/work-events";
import { workItems } from "../../schema/work-items";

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
	const child = alias(coreTable(db, workItems), "child");
	const postgres = coreStore(db) === "postgres";
	const outcome = sql`lower(coalesce(${jsonRead(db, parent.acceptanceContract, ["doneLooksLike"])}, ''))`;
	const quote = postgres ? sql`chr(34)` : sql`char(34)`;
	const wordsIn = (text: SQL) =>
		["\n", "\t", ".", ",", ":", ";", "(", ")", "/", "-", "`"].reduce(
			(words, separator) => sql`replace(${words}, ${separator}, ' ')`,
			sql`replace(${text}, ${quote}, ' ')`,
		);
	const words = sql`' ' || ${wordsIn(outcome)} || ' '`;
	const childTitle = sql`trim(${wordsIn(sql`lower(${child.title})`)})`;
	const contains = (text: SQL, term: SQL) =>
		postgres
			? sql`strpos(${text}, ${term}) > 0`
			: sql`instr(${text}, ${term}) > 0`;
	const description = sql`lower(ltrim(coalesce(${parent.description}, '')))`;
	return sql<boolean>`${exists(
		db
			.select({ one: sql`1` })
			.from(child)
			.where(
				and(
					eq(child.parentWorkItemId, parent.id),
					eq(child.orgId, parent.orgId),
					notInArray(child.disposition, ["completed", "cancelled"]),
					isNull(child.reviewOfWorkItemId),
					sql`(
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
				OR ${contains(outcome, sql`lower(${child.id})`)}
				OR (length(${child.id}) = 36 AND ${contains(outcome, sql`lower(substr(${child.id}, 1, 8))`)})
				OR (${childTitle} <> '' AND ${contains(words, sql`' ' || ${childTitle} || ' '`)})
		)`,
				),
			),
	)}`
		.inlineParams()
		.mapWith(Boolean);
}

/** Keep this predicate in sync with the D1 and Postgres admission guards. */
export function landedAndUnverified(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql`COALESCE(${latestMainLanding(db, orgId, workItemId, (_landing, unverified) => unverified)}, ${booleanValue(db, false)})`;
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
		(landing, unverified) =>
			sql`(${unverified} AND NOT ${runRequestedAfterLanding(db, landing)})`,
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
		(landing, unverified) =>
			sql`CASE WHEN ${unverified} AND NOT ${runRequestedAfterLanding(db, landing)} THEN ${landing.id} END`,
	)}`;
}

type LandingAttempt = ReturnType<typeof alias<typeof workAttempts, "landing">>;

/**
 * A person asked for another run after the landing: they revised the Work to
 * a new admission revision, dispatched it again, or granted an Attempt. A
 * request counts only after the latest `work.completion_required`, so Work
 * that a passed Check left for its owner to complete stays held.
 */
function runRequestedAfterLanding(db: DbQueryClient, landing: LandingAttempt) {
	const events = coreTable(db, workEvents);
	const request = alias(events, "request");
	const closeout = alias(events, "closeout");
	return exists(
		db
			.select({ one: sql`1` })
			.from(request)
			.where(
				and(
					eq(request.orgId, landing.orgId),
					eq(request.workItemId, landing.workItemId),
					gt(request.occurredAt, landing.finishedAt),
					or(
						eq(request.eventType, "lane.attempt_granted").inlineParams(),
						and(
							eq(
								request.eventType,
								"work.specification_updated",
							).inlineParams(),
							eq(request.actorType, "user").inlineParams(),
							or(
								sql`COALESCE(${jsonRead(db, request.payload, ["ownerStarted"], "boolean")} = true, false)`,
								isNull(jsonType(db, request.payload, ["planningApproval"])),
							),
						),
					),
					notExists(
						db
							.select({ one: sql`1` })
							.from(closeout)
							.where(
								and(
									eq(closeout.orgId, request.orgId),
									eq(closeout.workItemId, request.workItemId),
									eq(
										closeout.eventType,
										"work.completion_required",
									).inlineParams(),
									gte(closeout.occurredAt, request.occurredAt),
								),
							),
					),
				),
			),
	);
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
		(landing, unverified) =>
			sql`CASE WHEN ${unverified} AND NOT ${runRequestedAfterLanding(db, landing)} THEN ${landing.finishedAt} END`,
	)}`;
}

/** Whether the latest landing on main was refuted by its own verification. */
export function latestLandingRefuted(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
) {
	return sql`COALESCE(${latestMainLanding(db, orgId, workItemId, (landing) =>
		eq(landing.outcome, "rejected").inlineParams(),
	)}, ${booleanValue(db, false)})`;
}

function latestMainLanding(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
	project: (landing: LandingAttempt, unverified: SQL) => SQL,
) {
	const landing = alias(coreTable(db, workAttempts), "landing");
	const decision = alias(coreTable(db, workEvents), "decision");
	const landed = eq(landing.outcome, "landed_unverified").inlineParams();
	const unverified = sql`${landed} AND ${notExists(
		db
			.select({ one: sql`1` })
			.from(decision)
			.where(
				and(
					eq(decision.attemptId, landing.id),
					eq(decision.eventType, "work.hand_in_sent_back").inlineParams(),
				),
			),
	)}`;
	return db
		.select({ result: project(landing, unverified) })
		.from(landing)
		.where(
			and(
				eq(landing.orgId, orgId),
				eq(landing.workItemId, workItemId),
				isNotNull(landing.finishedAt),
				mainSettlement(db, landing.metadata),
				or(
					landed,
					and(
						eq(landing.outcome, "rejected").inlineParams(),
						sql`${jsonRead(db, landing.metadata, ["failureCategory"])} = 'acceptance_failed'`,
					),
				),
			),
		)
		.orderBy(desc(landing.attemptNumber))
		.limit(1);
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
	const dependent = alias(coreTable(db, workItems), "dependent");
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
				AND ${exists(
					db
						.select({ one: sql`1` })
						.from(dependent)
						.where(
							and(
								eq(dependent.orgId, edge.orgId),
								eq(dependent.id, edge.toId),
								inArray(dependent.riskLevel, ["low", "medium"]).inlineParams(),
							),
						),
				)}
			)
		)
	)`;
}
