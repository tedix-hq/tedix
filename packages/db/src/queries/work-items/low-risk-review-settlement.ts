import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkItem,
	workAttempts as d1WorkAttempts,
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { jsonWrite } from "../../core-store/dialect";
import { createWorkItem } from "./crud";
import { ACTIVE_ATTEMPT_STATES, getScopedWorkItem } from "./factory-state";
import { awaitsEscalatedReviewDecision } from "./hand-in";
import { workReviewPolicy } from "@tedix/db/queries/work-items/work-review-policy";
import { postedReviewFindings } from "@tedix/db/queries/work-items/review-findings";
import {
	reviewEvent,
	settlementVerification,
} from "@tedix/db/queries/work-items/review-steps";

/** Low and medium Work completes on landing; only high, critical or irreversible Work waits on a Check. */
function skipsCheckGate(item: WorkItem) {
	return (
		(item.riskLevel === "low" || item.riskLevel === "medium") &&
		item.metadata?.destructive !== true &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep
	);
}

/**
 * Complete low and medium risk Work whose Check passed its deadline or failed
 * after a rethink, and file each open finding as new Work. Returns how many
 * items were completed.
 */
export async function settleLapsedLowRiskReviews(
	db: DbQueryClient,
	orgId: string,
	at: string,
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const attempts = coreTable(db, d1WorkAttempts);
	const candidates = await db
		.select()
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				inArray(items.riskLevel, ["low", "medium"]),
				eq(items.reviewPolicy, "check"),
			),
		)
		.orderBy(asc(items.reviewDueAt), asc(items.id))
		.limit(100);
	let completed = 0;
	for (const item of candidates) {
		if (!skipsCheckGate(item) || workReviewPolicy(item) !== "check") continue;
		const escalated = awaitsEscalatedReviewDecision(item);
		const overdue = !!item.reviewDueAt && item.reviewDueAt < at;
		if (!escalated && !overdue) continue;
		const step = item.reviewWorkItemId
			? await getScopedWorkItem(db, orgId, item.reviewWorkItemId).catch(
					() => undefined,
				)
			: undefined;
		const openStep =
			step?.disposition === "accepted" && step.reviewOfWorkItemId === item.id
				? step
				: undefined;
		if (openStep) {
			const [active] = await db
				.select({ id: attempts.id })
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, orgId),
						eq(attempts.workItemId, openStep.id),
						inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
						sql`(${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${at})`,
					),
				)
				.limit(1);
			if (active) continue;
		}
		const findings = postedReviewFindings(item).filter((f) => !f.preExisting);
		const completionId = crypto.randomUUID();
		const after = sql`${items.version} = ${item.version + 1} AND ${items.updatedAt} = ${at}`;
		const reason = escalated
			? "The Check after a rethink failed."
			: `The Check did not finish by ${item.reviewDueAt}.`;
		const followUpId = findings.length ? crypto.randomUUID() : undefined;
		const [done] = await db.batch([
			db
				.update(items)
				.set({
					disposition: "completed",
					completedAt: at,
					reviewDueAt: null,
					reviewWorkItemId: null,
					metadata: jsonWrite(
						db,
						items.metadata,
						["reviewCompletionId"],
						completionId,
					),
					updatedAt: at,
					version: sql`${items.version} + 1`,
				})
				.where(
					and(
						eq(items.orgId, orgId),
						eq(items.id, item.id),
						eq(items.version, item.version),
						eq(items.disposition, "accepted"),
					),
				)
				.returning({ id: items.id }),
			reviewEvent(db, {
				item,
				system: true,
				at,
				after,
				changesItem: "matched",
				event: "work.completed",
				payload: {
					reason,
					completion: "low_risk_review_lapsed",
					...(followUpId ? { followUpWorkItemId: followUpId } : {}),
					...settlementVerification(undefined),
				},
			}),
			db
				.insert(comments)
				.values({
					id: `${item.id}:low-risk-review-lapsed`,
					orgId,
					workItemId: item.id,
					authorType: "system",
					body: `${reason} Low and medium risk Work completes on landing and is verified live afterwards, so it no longer waits on a Check.${followUpId ? ` Open findings moved to Work ${followUpId}.` : ""}`,
					createdAt: at,
				})
				.onConflictDoNothing(),
			...(openStep
				? [
						db
							.update(items)
							.set({
								disposition: "cancelled",
								cancelledAt: at,
								dispatchState: "held",
								updatedAt: at,
								version: sql`${items.version} + 1`,
							})
							.where(
								and(
									eq(items.orgId, orgId),
									eq(items.id, openStep.id),
									eq(items.disposition, "accepted"),
									sql`EXISTS (SELECT 1 FROM ${items} p WHERE p.org_id = ${orgId} AND p.id = ${item.id} AND p.disposition = 'completed' AND p.updated_at = ${at})`,
								),
							),
					]
				: []),
		]);
		if (!done.length) continue;
		completed++;
		announceCommittedWorkItemChange(orgId, item.id);
		if (openStep) announceCommittedWorkItemChange(orgId, openStep.id);
		if (followUpId)
			await createWorkItem(db, {
				id: followUpId,
				orgId,
				title: `Open findings: ${item.title}`.slice(0, 500),
				description: `Work ${item.id} completed without its Check (${reason}). These findings from earlier Checks are still open:\n\n${findings.map((f) => `- ${f.id}: ${f.text}`).join("\n")}`,
				riskLevel: item.riskLevel,
				reviewPolicy: "none",
				accountableOwnerType: item.accountableOwnerType ?? undefined,
				accountableOwnerId: item.accountableOwnerId ?? undefined,
				projectId: item.projectId ?? undefined,
				priority: item.priority,
				metadata: {
					sourceWorkItemId: item.id,
					source: "lapsed-low-risk-check",
				},
				createdAt: at,
			});
	}
	return completed;
}
