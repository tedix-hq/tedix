import { jsonRead, jsonWrite } from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../../schema-pg/core";
import { and, asc, eq, inArray, isNotNull, lt, or, sql } from "drizzle-orm";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import { getRunnerChecks, listRunnerPolicyOrgs } from "../runner-policy";
import { createWorkItem } from "./work-item-create";
import { ACTIVE_ATTEMPT_STATES, getScopedWorkItem } from "./factory-state";
import { awaitsEscalatedReviewDecision } from "./hand-in";
import { openOwedPublishedChecks } from "./owed-published-checks";
import {
	publicationIsUnsettled,
	publishedWithoutReview,
} from "./published-without-review";
import { getWorkRunBlockWait } from "./run-block-waits";
import {
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import { postedReviewFindings } from "@tedix/db/queries/work-items/review-findings";
import { reviewEvent } from "./review-event";
import { settlementVerification } from "./review-verification";

/**
 * The hourly sweep: settle lapsed Checks in every organization with a runner
 * policy, where Checks run, so a Check deadline is acted on within the hour.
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
		item.riskLevel !== "critical" &&
		item.metadata?.destructive !== true &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep
	);
}

/**
 * Complete handed-in Work whose Check has no verdict by its deadline and is
 * not running, for example a Check waiting on an unanswered prerequisite, a
 * release or a runner that keeps failing. Low and medium risk Work also
 * completes when its Check failed after a rethink, a Fix is still open, or no
 * Check is open for it at all; only a Check still in time keeps it waiting.
 * High-risk Work completes only from a lapsed Check: a Fix it still owes, or a
 * failed Check waiting on the owner's decision, keeps it open. Critical and
 * destructive Work needs approval and never lapses. Open findings move to new
 * Work. Returns how many items were completed.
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
				or(
					and(
						eq(items.riskLevel, "high"),
						inArray(items.reviewPolicy, ["check", "review"]),
						lt(items.reviewDueAt, at),
					),
					and(
						inArray(items.riskLevel, ["low", "medium"]),
						inArray(items.reviewPolicy, ["check", "review", "none"]),
					),
				),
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
		const high = item.riskLevel === "high";
		if (policy !== "check" && (high || policy !== "none")) continue;
		const escalated = policy === "check" && awaitsEscalatedReviewDecision(item);
		const overdue = !!item.reviewDueAt && item.reviewDueAt < at;
		if (high && (escalated || !overdue)) continue;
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
		// A high-risk Fix still owed is not a lapsed Check.
		if (high && openStep?.metadata?.reviewStep !== "check") continue;
		// A low or medium risk Check still in time keeps its wait; a Fix or a
		// missing Check does not.
		if (
			!high &&
			openStep?.metadata?.reviewStep === "check" &&
			!escalated &&
			!overdue
		)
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
		const waiting =
			high && openStep
				? await getWorkRunBlockWait(db, orgId, openStep.id, at)
				: null;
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
		const body = high
			? `${reason}${waiting ? ` It was waiting: ${waiting}.` : ""} The Work completes without its Check, so nothing stays open on a Check that cannot run. The production verification pass checks the live result later, and an owner or admin can request a new Check from the Work page (tedix work recheck ${item.id}).`
			: `${reason} Low and medium risk Work completes on landing and is verified live afterwards, so it no longer waits on a Check.`;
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
					completion: high ? "check_lapsed" : "low_risk_review_lapsed",
					...(waiting ? { checkWait: waiting } : {}),
					...(followUpId ? { followUpWorkItemId: followUpId } : {}),
					...settlementVerification(undefined),
				},
			}),
			db
				.insert(comments)
				.values({
					id: `${item.id}:${high ? "check-lapsed" : "low-risk-review-lapsed"}`,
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
