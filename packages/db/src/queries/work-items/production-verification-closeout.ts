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
} from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workEvents as d1WorkEvents } from "../../schema/work-events";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { getRunnerChecks } from "../runner-policy";
import {
	heldLandingAttemptId,
	heldLandingFinishedAt,
	latestLandingRefuted,
} from "./dependency-readiness";
import { ACTIVE_ATTEMPT_STATES, getScopedWorkItem } from "./factory-state";
import { getProjectReviewRules } from "./project-review-rules";
import { workCheckRequirement } from "./review-level";
import { reviewEvent } from "./review-steps";
import { ownerOnlyCompletionProblem } from "./work-review-policy";

/** Hand-in reasons for a check someone asked for, not one policy added. */
const EXPLICIT_CHECK_REASONS = new Set([
	"This Work asks for an independent check.",
	"The maker asked for an independent check.",
]);

/**
 * Complete low and medium risk Work that is handed in and only waiting on an
 * independent check its organization no longer asks for. The open Check is
 * cancelled; the production verification pass looks at the result instead.
 * Work an area rule or risk policy keeps for review, Work whose check was
 * explicitly asked for, and Work only its owner may complete keep waiting.
 */
export async function completeWorkWaitingOnUnrequiredChecks(
	db: DbQueryClient,
	params: {
		orgId: string;
		now: string;
		limit?: number;
		/** Only this original, for example right after its Fix landed. */
		workItemId?: string;
	},
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const comments = coreTable(db, d1WorkItemComments);
	const events = coreTable(db, d1WorkEvents);
	// Org and disposition lead idx_work_items_lane_executor.
	const candidates = await db
		.select({ id: items.id, orgId: items.orgId })
		.from(items)
		.where(
			and(
				eq(items.orgId, params.orgId),
				params.workItemId ? eq(items.id, params.workItemId) : undefined,
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				eq(items.reviewPolicy, "check"),
				isNotNull(items.reviewWorkItemId),
				inArray(items.riskLevel, ["low", "medium"]),
				sql`${items.reviewOfWorkItemId} IS NULL`,
				sql`EXISTS (SELECT 1 FROM work_items open_check
					WHERE open_check.org_id = ${items.orgId}
					AND open_check.id = ${items.reviewWorkItemId}
					AND open_check.disposition = 'accepted'
					AND ${jsonRead(db, sql`open_check.metadata`, ["reviewStep"])} = 'check')`,
				sql`NOT EXISTS (SELECT 1 FROM ${attempts} active_attempt
					WHERE active_attempt.org_id = ${items.orgId}
					AND active_attempt.work_item_id = ${items.reviewWorkItemId}
					AND active_attempt.runtime_state IN (${sql.join(
						ACTIVE_ATTEMPT_STATES.map((state) => sql`${state}`),
						sql`, `,
					)})
					AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${params.now}))`,
			),
		)
		.orderBy(asc(items.handedInAt), asc(items.id))
		.limit(params.limit ?? 50);
	if (!candidates.length) return 0;
	const checks = await getRunnerChecks(db, params.orgId);
	let completed = 0;
	for (const candidate of candidates) {
		const item = await getScopedWorkItem(db, candidate.orgId, candidate.id);
		const checkId = item.reviewWorkItemId;
		if (
			!checkId ||
			item.metadata?.destructive === true ||
			ownerOnlyCompletionProblem(item, checks)
		)
			continue;
		const project = (
			await getProjectReviewRules(db, item.orgId, [item.projectId])
		).get(item.projectId ?? "");
		if (
			checks.required &&
			workCheckRequirement(item, checks, project?.rule, project?.name)
		)
			continue;
		// A check the Work or its maker asked for stays, as at hand-in.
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
		if (EXPLICIT_CHECK_REASONS.has(String(handIn?.payload?.reviewReason)))
			continue;
		const at = params.now;
		const changed = sql`version = ${item.version + 1} AND updated_at = ${at} AND disposition = 'completed'`;
		const [updated] = await db.batch([
			db
				.update(items)
				.set({
					reviewPolicy: "none",
					reviewWorkItemId: null,
					reviewDueAt: null,
					disposition: "completed",
					completedAt: at,
					updatedAt: at,
					version: item.version + 1,
				})
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						eq(items.version, item.version),
						eq(items.disposition, "accepted"),
						eq(items.reviewWorkItemId, checkId),
					),
				)
				.returning({ id: items.id }),
			reviewEvent(db, {
				item,
				system: true,
				actorId: "production-verification",
				at,
				after: changed,
				event: "work.completed",
				payload: {
					priorReviewPolicy: "check",
					reviewPolicy: "none",
					reviewReason:
						"Low and medium risk Work completes on landing; the production verification pass replaces its pending check.",
					replacedCheckWorkItemId: checkId,
					verification: { method: "none", evidenceRefs: [] },
				},
			}),
			db
				.update(items)
				.set({
					disposition: "cancelled",
					cancelledAt: at,
					dispatchState: "held",
					updatedAt: at,
					version: sql`${items.version} + 1`,
					metadata: jsonWrite(
						db,
						items.metadata,
						["settleReason"],
						"replaced by the production verification pass",
					),
				})
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, checkId),
						eq(items.disposition, "accepted"),
						sql`EXISTS (SELECT 1 FROM ${items} original WHERE original.org_id = ${item.orgId} AND original.id = ${item.id} AND original.version = ${item.version + 1} AND original.disposition = 'completed')`,
					),
				),
			db
				.insert(comments)
				.values({
					id: `${checkId}:production-verification`,
					orgId: item.orgId,
					workItemId: item.id,
					authorType: "system",
					authorId: "production-verification",
					body: `Completed on landing: low and medium risk Work no longer waits for an independent check. Check ${checkId} was cancelled; the next production verification pass looks at the live result and files Fix Work if it finds a real failure.`,
					createdAt: at,
				})
				.onConflictDoNothing(),
		]);
		if (!updated.length) continue;
		completed++;
		announceCommittedWorkItemChange(item.orgId, item.id);
		announceCommittedWorkItemChange(item.orgId, checkId);
	}
	return completed;
}

/** How long a landing waits before the backlog sweep closes its Work. */
const LANDED_GRACE_MS = 12 * 3_600_000;

/**
 * Complete low and medium risk Work whose result landed on main but that
 * never reached completion: Work landed before it completed on landing, a
 * handed-in item whose Check rounds ran out, a Fix whose commits landed while
 * its Attempt failed, or Work a landed Attempt still holds (`landedResultHolds`:
 * nothing confirmed it and nobody asked for another run since).
 * A Check its original no longer waits on is cancelled. Open Checks stay with
 * `completeWorkWaitingOnUnrequiredChecks`; an open Fix stays open as its own
 * Work. High and critical risk Work, approvals, owner-only and destructive
 * Work, always-check areas and Work with a running Attempt are left alone.
 */
export async function completeLandedWork(
	db: DbQueryClient,
	params: {
		orgId: string;
		now: string;
		limit?: number;
		/** Only this item, for example the original of a Fix just closed. */
		workItemId?: string;
	},
) {
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const comments = coreTable(db, d1WorkItemComments);
	const before = params.workItemId
		? params.now
		: new Date(Date.parse(params.now) - LANDED_GRACE_MS).toISOString();
	const landingFinishedAt = heldLandingFinishedAt(db, items.orgId, items.id);
	// Org and disposition lead idx_work_items_lane_executor; the landing
	// subqueries run only for accepted low and medium risk rows.
	const candidates = await db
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
				or(
					and(isNotNull(items.landedAt), lte(items.landedAt, before)),
					sql`${landingFinishedAt} <= ${before}`,
				),
				sql`NOT ${latestLandingRefuted(db, items.orgId, items.id)}`,
				sql`(${items.reviewWorkItemId} IS NULL OR NOT EXISTS (
					SELECT 1 FROM work_items open_check
					WHERE open_check.org_id = ${items.orgId}
					AND open_check.id = ${items.reviewWorkItemId}
					AND open_check.disposition = 'accepted'
					AND ${jsonRead(db, sql`open_check.metadata`, ["reviewStep"])} = 'check'))`,
				sql`NOT EXISTS (SELECT 1 FROM ${attempts} active_attempt
					WHERE active_attempt.org_id = ${items.orgId}
					AND active_attempt.work_item_id = ${items.id}
					AND active_attempt.runtime_state IN (${sql.join(
						ACTIVE_ATTEMPT_STATES.map((state) => sql`${state}`),
						sql`, `,
					)})
					AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${params.now}))`,
			),
		)
		.orderBy(asc(items.updatedAt), asc(items.id))
		.limit(params.limit ?? 50);
	if (!candidates.length) return 0;
	const checks = await getRunnerChecks(db, params.orgId);
	let closed = 0;
	for (const candidate of candidates) {
		const item = await getScopedWorkItem(db, params.orgId, candidate.id);
		const step = item.metadata?.reviewStep;
		if (
			item.metadata?.destructive === true ||
			ownerOnlyCompletionProblem(item, checks)
		)
			continue;
		if (!step && checks.required) {
			const project = (
				await getProjectReviewRules(db, item.orgId, [item.projectId])
			).get(item.projectId ?? "");
			if (workCheckRequirement(item, checks, project?.rule, project?.name))
				continue;
		}
		const originalId = item.reviewOfWorkItemId ?? item.parentWorkItemId;
		if (step === "check" && originalId) {
			const original = await getScopedWorkItem(
				db,
				item.orgId,
				originalId,
			).catch(() => undefined);
			// A Check its original still waits on is not a backlog item.
			if (
				original?.disposition === "accepted" &&
				original.reviewWorkItemId === item.id
			)
				continue;
		}
		const cancels = step === "check";
		const at = params.now;
		const landingAttemptId = candidate.landingAttemptId;
		const fixId =
			!step && item.reviewWorkItemId ? item.reviewWorkItemId : undefined;
		const changed = sql`version = ${item.version + 1} AND updated_at = ${at} AND disposition = ${cancels ? "cancelled" : "completed"}`;
		const reason = cancels
			? "Its original no longer waits on this Check, and its Attempt landed a result instead of a verdict."
			: "Low and medium risk Work completes when its result lands; the production verification pass checks the live result.";
		const [updated] = await db.batch([
			db
				.update(items)
				.set({
					...(cancels
						? { disposition: "cancelled" as const, cancelledAt: at }
						: {
								disposition: "completed" as const,
								completedAt: at,
								...(step ? {} : { reviewPolicy: "none" as const }),
								...(landingAttemptId && !step
									? {
											handedInAt: sql`COALESCE(${items.handedInAt}, ${at})`,
											handedInAttemptId: sql`COALESCE(${items.handedInAttemptId}, ${landingAttemptId})`,
										}
									: {}),
							}),
					reviewWorkItemId: null,
					reviewDueAt: null,
					dispatchState: "held",
					updatedAt: at,
					version: item.version + 1,
				})
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						eq(items.version, item.version),
						eq(items.disposition, "accepted"),
					),
				)
				.returning({ id: items.id }),
			reviewEvent(db, {
				item,
				system: true,
				actorId: "production-verification",
				at,
				after: changed,
				event: cancels ? "work.cancelled" : "work.completed",
				payload: {
					completion: "landed_backlog",
					reviewReason: reason,
					landingAttemptId: landingAttemptId ?? null,
					landedAt: item.landedAt ?? null,
					openFixWorkItemId: fixId ?? null,
					verification: { method: "none", evidenceRefs: [] },
				},
			}),
			db
				.insert(comments)
				.select(
					db
						.select({
							id: sql<string>`${`${item.id}:landed-closeout:${item.version}`}`.as(
								"id",
							),
							orgId: items.orgId,
							workItemId: items.id,
							authorType: sql<"system">`'system'`.as("author_type"),
							authorId: sql<string>`'production-verification'`.as("author_id"),
							body: sql<string>`${
								cancels
									? `Cancelled: ${reason}`
									: `Completed: its result landed on main${landingAttemptId ? ` in Attempt ${landingAttemptId}` : ""}. ${reason}${fixId ? ` Fix ${fixId} stays open as its own Work.` : ""} If the live result fails, the pass files Fix Work that references this item.`
							}`.as("body"),
							createdAt: sql<string>`${at}`.as("created_at"),
						})
						.from(items)
						.where(
							and(eq(items.orgId, item.orgId), eq(items.id, item.id), changed),
						),
				)
				.onConflictDoNothing(),
		]);
		if (!updated.length) continue;
		closed++;
		announceCommittedWorkItemChange(item.orgId, item.id);
	}
	return closed;
}
