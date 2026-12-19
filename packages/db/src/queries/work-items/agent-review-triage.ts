import {
	and,
	count,
	eq,
	gt,
	gte,
	isNull,
	lte,
	max,
	notExists,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { DbQueryClient } from "../../query-client";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";

import { coreTable } from "../../core-store/client";
import {
	booleanValue,
	coreStore,
	jsonRead,
	jsonParameter,
} from "../../core-store/dialect";
import { noteWorkItemChange } from "../../core-store/work-change";

/** Materialize a bounded recent window before examining comments; never scan the project history. */
export function buildAgentReviewsForTriageStatement(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		leadTediId: string;
		maxRetries: number;
		retryBefore: string;
		recentAfter: string;
		limit: number;
	},
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const retry = alias(comments, "retry");
	const result = alias(comments, "result");
	const isMarked = (column: SQLWrapper, flag: string) =>
		eq(jsonRead(db, column, [flag], "boolean"), booleanValue(db, true));
	const recentRows = db
		.select({
			id: sql<string>`${items.id}`.as("id"),
			orgId: sql<string>`${items.orgId}`.as("org_id"),
			createdAt: sql<string>`${items.createdAt}`.as("created_at"),
		})
		.from(
			coreStore(db) === "d1"
				? sql`${items} INDEXED BY idx_work_items_org_project_created`
				: items,
		)
		.where(
			and(
				eq(items.orgId, p.orgId),
				eq(items.projectId, p.projectId),
				gte(items.createdAt, p.recentAfter),
				isMarked(items.metadata, "agentReview"),
			),
		)
		.orderBy(items.createdAt, items.id)
		.limit(400);
	const recent = db.$with("recent").as(recentRows);
	const retryFilter = and(
		eq(retry.orgId, recent.orgId),
		eq(retry.workItemId, recent.id),
		isMarked(retry.metadata, "agentReviewRetry"),
	);
	const retries = db.select({ count: count() }).from(retry).where(retryFilter);
	const lastRetry = db
		.select({ at: max(retry.createdAt) })
		.from(retry)
		.where(retryFilter);
	const pendingRows = db
		.select({
			id: recent.id,
			createdAt: sql<string>`${recent.createdAt}`.as("createdAt"),
			retries: sql<number>`${retries}`.as("retries"),
			lastRetry: sql<string | null>`${lastRetry}`.as("lastRetry"),
		})
		.from(recent)
		.where(
			notExists(
				db
					.select({ one: sql`1` })
					.from(result)
					.where(
						and(
							eq(result.orgId, recent.orgId),
							eq(result.workItemId, recent.id),
							eq(result.authorType, "tedi").inlineParams(),
							eq(result.authorId, p.leadTediId),
							isMarked(result.metadata, "agentReviewTriageResult"),
							gt(sql`length(trim(${result.body}))`, sql`0`),
						),
					),
			),
		);
	const pending = db.$with("pending").as(pendingRows);
	const page = db
		.select()
		.from(pending)
		.where(
			and(
				lte(pending.retries, p.maxRetries),
				or(isNull(pending.lastRetry), lte(pending.lastRetry, p.retryBefore)),
			),
		)
		.orderBy(pending.createdAt, pending.id)
		.limit(p.limit);
	// Drizzle's WITH builder cannot mark a CTE MATERIALIZED. Without that fence
	// SQLite repeats the correlated comment lookups after flattening.
	return db.all<Awaited<typeof page>[number]>(sql`
		WITH recent AS MATERIALIZED ${recentRows}, pending AS MATERIALIZED ${pendingRows}
		${page.getSQL()}`);
}

export async function listAgentReviewsForTriage(
	db: DbQueryClient,
	p: Parameters<typeof buildAgentReviewsForTriageStatement>[1],
) {
	return buildAgentReviewsForTriageStatement(db, p);
}

/** Claim both the project tick slot and review attempt atomically before dispatch. */
export async function claimAgentReviewRetry(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		retry: number;
		at: string;
		tickSlotId: string;
	},
) {
	const workItemComments = coreTable(db, d1WorkItemComments);
	const [, attempt] = await db.batch([
		db
			.insert(workItemComments)
			.values({
				id: p.tickSlotId,
				orgId: p.orgId,
				workItemId: p.workItemId,
				authorType: "system",
				body: "Review triage tick slot reserved.",
				metadata: {},
				createdAt: p.at,
			})
			.onConflictDoNothing(),
		db
			.insert(workItemComments)
			.select(
				db
					.select({
						id: sql<string>`${`${p.workItemId}:agent-review-retry:${p.retry}`}`.as(
							"id",
						),
						orgId: sql<string>`${p.orgId}`.as("org_id"),
						workItemId: sql<string>`${p.workItemId}`.as("work_item_id"),
						authorType: sql<"system">`'system'`.as("author_type"),
						body: sql<string>`'Review triage attempted; completion remains unverified.'`.as(
							"body",
						),
						metadata: sql<
							Record<string, JsonValue>
						>`${jsonParameter(db, { agentReviewRetry: true, retry: p.retry })}`.as(
							"metadata",
						),
						createdAt: sql<string>`${p.at}`.as("created_at"),
					})
					.from(workItemComments)
					.where(
						and(
							eq(workItemComments.id, p.tickSlotId),
							eq(workItemComments.orgId, p.orgId),
							eq(workItemComments.workItemId, p.workItemId),
						),
					),
			)
			.onConflictDoNothing()
			.returning({ id: workItemComments.id }),
	]);
	return attempt.length === 1;
}

export async function recordAgentReviewTriageNotice(
	db: DbQueryClient,
	p: {
		orgId: string;
		workItemId: string;
		state: "digest";
		projectId: string;
		at: string;
	},
) {
	noteWorkItemChange(p.orgId, p.workItemId);
	const workEvents = coreTable(db, d1WorkEvents);
	const hash = await sha256Hex(
		`${p.orgId}:${p.projectId}:agent-review:digest:${p.at.slice(0, 10)}`,
	);
	const id = `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-a${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
	await db
		.insert(workEvents)
		.values({
			id,
			orgId: p.orgId,
			workItemId: p.workItemId,
			eventType: "agent_review.digest",
			actorType: "system",
			actorId: "agent-review-triage",
			payload: {
				summary:
					"Daily private agent review queue digest. Open the review project to inspect pending triage.",
			},
			occurredAt: p.at,
		})
		.onConflictDoNothing();
}
