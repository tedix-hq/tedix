import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";
import { and, asc, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import { getRunnerChecks, listRunnerPolicyOrgs } from "../runner-policy";
import { createWorkItem } from "./work-item-create";
import { ACTIVE_ATTEMPT_STATES, getScopedWorkItem } from "./factory-state";
import {
	awaitsEscalatedReviewDecision,
	reviewOwnerWaitReason,
} from "./hand-in";
import { openOwedPublishedChecks } from "./owed-published-checks";
import {
	publicationIsUnsettled,
	publishedWithoutReview,
} from "./published-without-review";
import {
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import { postedReviewFindings } from "./review-findings";
import { workNotBefore } from "./readiness-details";
import { reviewEvent } from "./review-event";
import { settlementVerification } from "./review-verification";

/**
 * The hourly sweep: settle lapsed low and medium risk Checks in every
 * organization with a runner policy, where Checks run, within the hour.
 * The daily Work steward settles every other organization. Returns how many
 * items were completed and how many organizations failed.
 */
export async function settleLapsedChecksInAllOrgs(
	db: DbQueryClient,
	at: string,
) {
	// A small table; work_items has no index for a read across organizations.
	const orgs = await listRunnerPolicyOrgs(db);
	let lapsedChecksSettled = 0;
	let lapsedCheckOrgErrors = 0;
	for (const orgId of orgs) {
		try {
			lapsedChecksSettled += await settleLapsedChecks(db, orgId, at);
		} catch (error) {
			lapsedCheckOrgErrors++;
			console.warn("[lapsed-checks] organization failed", {
				orgId,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return { lapsedChecksSettled, lapsedCheckOrgErrors };
}

/** Checked Work itself, not a Check or Fix step. */
function isCheckedWork(item: WorkItem) {
	return (
		item.metadata?.destructive !== true &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep
	);
}

/**
 * Complete handed-in low and medium risk Work whose Check has no verdict by its
 * deadline and is not running, for example a Check waiting on an unanswered
 * prerequisite, a release or a runner that keeps failing. It also completes when
 * its Check failed after a rethink, a Fix is still open, or no Check is open for
 * it at all; only a Check still in time keeps it waiting. Open findings move to
 * new Work. Higher risk and destructive Work never completes here: nothing has
 * proved it, so it stays open with its Check. Returns how many items were
 * completed.
 */
export async function settleLapsedChecks(
	db: DbQueryClient,
	orgId: string,
	at: string,
) {
	const items = workItems;
	const comments = workItemComments;
	const attempts = workAttempts;
	// First replace what ended without a verdict, so nothing below closes on it.
	await openOwedPublishedChecks(db, { orgId, at });
	const candidates = await db
		.select()
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				sql`${jsonRead(items.metadata, ["shipAndVerify"])} IS NULL`,
				inArray(items.riskLevel, ["low", "medium"]),
				inArray(items.reviewPolicy, ["check", "review", "none"]),
			),
		)
		// Work with no Check deadline first: it waits on nothing that can run.
		.orderBy(
			asc(sql`${items.reviewDueAt} IS NOT NULL`),
			asc(items.reviewDueAt),
			asc(items.id),
		)
		.limit(100);
	let checks: Awaited<ReturnType<typeof getRunnerChecks>> | undefined;
	let completed = 0;
	for (const item of candidates) {
		if (!isCheckedWork(item)) continue;
		const policy = workReviewPolicy(item);
		if (policy !== "check" && policy !== "none") continue;
		if (policy === "check" && reviewOwnerWaitReason(item)) continue;
		const escalated = policy === "check" && awaitsEscalatedReviewDecision(item);
		const overdue = !!item.reviewDueAt && item.reviewDueAt < at;
		checks ??= await getRunnerChecks(db, orgId);
		if (ownerOnlyCompletionProblem(item, checks)) continue;
		const step = item.reviewWorkItemId
			? await getScopedWorkItem(db, orgId, item.reviewWorkItemId).catch(
					() => undefined,
				)
			: undefined;
		const openStep =
			step?.disposition === "accepted" && step.reviewOfWorkItemId === item.id
				? step
				: undefined;
		if (openStep && workNotBefore(openStep, at)) continue;
		// A Check still in time keeps its wait; a Fix or a missing Check does not.
		if (openStep?.metadata?.reviewStep === "check" && !escalated && !overdue)
			continue;
		// Nobody reviewed this published change before it went out, so only a
		// passing verdict for all of it, or the owner, closes the Work.
		if (
			publishedWithoutReview(item) &&
			(openStep?.metadata?.reviewStep === "check" ||
				(!escalated && (await publicationIsUnsettled(db, item))))
		)
			continue;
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
			: overdue
				? `The Check did not finish by ${item.reviewDueAt}.`
				: openStep
					? "Its Check asked for a Fix that has not finished."
					: "No Check is open for it.";
		const followUpId = findings.length ? crypto.randomUUID() : undefined;
		const body = `${reason} Low and medium risk Work completes on landing and is verified live afterwards, so it no longer waits on a Check.`;
		const [done] = await db.batch([
			db
				.update(items)
				.set({
					disposition: "completed",
					completedAt: at,
					reviewDueAt: null,
					reviewWorkItemId: null,
					metadata: jsonWrite(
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
				actorId: "check-deadline",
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
					body: `${body}${followUpId ? ` Open findings moved to Work ${followUpId}.` : ""}`.slice(
						0,
						4000,
					),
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
					source: "lapsed-check",
				},
				createdAt: at,
			});
	}
	return completed;
}
