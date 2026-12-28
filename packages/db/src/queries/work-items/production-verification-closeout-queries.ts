import { jsonRead } from "../../core-store/pg-sql";
import {
	workAttempts,
	workEvents,
	workItems,
} from "../../schema-pg/tables/work";
import {
	and,
	asc,
	desc,
	eq,
	inArray,
	isNotNull,
	lte,
	ne,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import {
	heldLandingAttemptId,
	heldLandingFinishedAt,
	latestLandingRefuted,
} from "./dependency-readiness";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";
import { publishedWithoutReview } from "./published-without-review";

export type CloseoutParams = {
	orgId: string;
	now: string;
	limit?: number;
	/** Restrict closeout to one item, for example the original of a Fix just closed. */
	workItemId?: string;
};

/** How long a landing waits before the backlog sweep closes its Work. */
const LANDED_GRACE_MS = 12 * 3_600_000;

/** Hand-in reasons for a check someone asked for, not one policy added. */
const EXPLICIT_CHECK_REASONS = new Set([
	"This Work asks for an independent check.",
	"The maker asked for an independent check.",
]);

function hasOpenCheck(
	db: DbQueryClient,
	items: Pick<typeof workItems, "orgId" | "reviewWorkItemId">,
) {
	return sql`EXISTS (SELECT 1 FROM work_items open_check
		WHERE open_check.org_id = ${items.orgId}
		AND open_check.id = ${items.reviewWorkItemId}
		AND open_check.disposition = 'accepted'
		AND ${jsonRead(sql`open_check.metadata`, ["reviewStep"])} = 'check')`;
}

function hasNoActiveAttempt(
	db: DbQueryClient,
	orgId: SQLWrapper,
	workItemId: SQLWrapper,
	now: string,
) {
	const attempts = workAttempts;
	return sql`NOT EXISTS (SELECT 1 FROM ${attempts} active_attempt
		WHERE active_attempt.org_id = ${orgId}
		AND active_attempt.work_item_id = ${workItemId}
		AND active_attempt.runtime_state IN (${sql.join(
			ACTIVE_ATTEMPT_STATES.map((state) => sql`${state}`),
			sql`, `,
		)})
		AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${now}))`;
}

export async function listPendingCheckCloseoutCandidates(
	db: DbQueryClient,
	params: CloseoutParams,
) {
	const items = workItems;
	// Org and disposition lead idx_work_items_lane_executor.
	return db
		.select({ id: items.id, orgId: items.orgId })
		.from(items)
		.where(
			and(
				eq(items.orgId, params.orgId),
				params.workItemId ? eq(items.id, params.workItemId) : undefined,
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				eq(items.reviewPolicy, "check"),
				sql`${jsonRead(items.metadata, ["shipAndVerify"])} IS NULL`,
				isNotNull(items.reviewWorkItemId),
				inArray(items.riskLevel, ["low", "medium"]),
				sql`${items.reviewOfWorkItemId} IS NULL`,
				hasOpenCheck(db, items),
				hasNoActiveAttempt(db, items.orgId, items.reviewWorkItemId, params.now),
			),
		)
		.orderBy(asc(items.handedInAt), asc(items.id))
		.limit(params.limit ?? 50);
}

export async function wasCheckExplicitlyRequested(
	db: DbQueryClient,
	item: Pick<typeof workItems.$inferSelect, "orgId" | "id" | "metadata">,
) {
	if (publishedWithoutReview(item)) return true;
	const events = workEvents;
	const [handIn] = await db
		.select({ payload: events.payload })
		.from(events)
		.where(
			and(
				eq(events.orgId, item.orgId),
				eq(events.workItemId, item.id),
				eq(events.eventType, "work.handed_in"),
			),
		)
		.orderBy(desc(events.sequence))
		.limit(1);
	return EXPLICIT_CHECK_REASONS.has(String(handIn?.payload?.reviewReason));
}

export async function listLandedCloseoutCandidates(
	db: DbQueryClient,
	params: CloseoutParams,
) {
	const items = workItems;
	const before = params.workItemId
		? params.now
		: new Date(Date.parse(params.now) - LANDED_GRACE_MS).toISOString();
	const landingFinishedAt = heldLandingFinishedAt(db, items.orgId, items.id);
	const latestResultAfterLanding = db
		.select({
			superseded: jsonRead(
				workAttempts.metadata,
				["supersededByWorkVersion"],
				"number",
			).as("superseded"),
		})
		.from(workAttempts)
		.where(
			and(
				eq(workAttempts.orgId, items.orgId),
				eq(workAttempts.workItemId, items.id),
				inArray(workAttempts.outcome, ["succeeded", "landed_unverified"]),
				sql`${workAttempts.finishedAt} >= ${items.landedAt}`,
			),
		)
		.orderBy(desc(workAttempts.attemptNumber))
		.limit(1);
	// Org and disposition lead idx_work_items_lane_executor; the landing
	// subqueries run only for accepted low and medium risk rows.
	return db
		.select({
			id: items.id,
			landingAttemptId: heldLandingAttemptId(db, items.orgId, items.id).as(
				"landing_attempt_id",
			),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, params.orgId),
				params.workItemId ? eq(items.id, params.workItemId) : undefined,
				eq(items.disposition, "accepted"),
				inArray(items.riskLevel, ["low", "medium"]),
				ne(items.reviewPolicy, "approval"),
				sql`${jsonRead(items.metadata, ["shipAndVerify"])} IS NULL`,
				or(
					and(
						isNotNull(items.landedAt),
						lte(items.landedAt, before),
						sql`(${latestResultAfterLanding}) IS NULL`,
					),
					sql`${landingFinishedAt} <= ${before}`,
				),
				sql`NOT ${latestLandingRefuted(db, items.orgId, items.id)}`,
				sql`(${items.reviewWorkItemId} IS NULL OR NOT ${hasOpenCheck(db, items)})`,
				hasNoActiveAttempt(db, items.orgId, items.id, params.now),
			),
		)
		.orderBy(asc(items.updatedAt), asc(items.id))
		.limit(params.limit ?? 50);
}
