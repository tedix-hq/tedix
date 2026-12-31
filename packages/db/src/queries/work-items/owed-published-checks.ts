import {
	and,
	eq,
	inArray,
	isNotNull,
	isNull,
	sql,
	type SQL,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isReopenedHold } from "@tedix/api-contract/schemas/work-execution";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { anyIds, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import type { WorkItem } from "../../schema/work-items";
import { workItemComments, workItems } from "../../schema-pg/tables/work";
import { getRunnerChecks } from "../runner-policy";
import { getScopedWorkItem, WorkFactoryError } from "./factory-state";
import { originalEvidence } from "./hand-in-delivery";
import {
	coveredCommits,
	type PublicationStep,
	publicationLedger,
	publishedWithoutReview,
	reviewStepIsOpen,
	reviewStepState,
	strings,
} from "./published-without-review";
import { reviewEvent } from "./review-event";
import { postedReviewFindings, reviewDue } from "./review-findings";
import {
	createReviewStep,
	noOpenCheck,
	reviewProjectStatements,
	latestReviewDelivery,
} from "./review-steps";
import { textOf } from "./review-verification";
import { workReviewPolicy } from "./work-review-policy";

/** A new Check for published commits that no verdict stands for. */
export function replacementCheck(
	db: DbQueryClient,
	original: WorkItem,
	params: {
		id: string;
		commits: readonly string[];
		steps: readonly PublicationStep[];
		checks: RunnerChecks;
		at: string;
		after: SQL;
		evidence?: string;
		/** The Check it replaces, when that one was not of a published change. */
		instead?: WorkItem;
	},
) {
	const { commits, instead } = params;
	const earlier = params.steps.filter((step) =>
		step.commits.some((sha) => commits.includes(sha)),
	);
	// Whoever may not judge the earlier Check may not judge this one.
	const last = earlier
		.filter((step) => step.metadata?.reviewStep === "check")
		.at(-1);
	const { reviewExcludedSessionId, reviewExcludedSessionKey } =
		(instead ?? last)?.metadata ?? {};
	const faults = earlier.flatMap((step) => {
		const verdict = step.metadata?.reviewVerdict;
		return step.state === "failed" && isRecord(verdict)
			? [...strings(verdict.findings), textOf(verdict.evidence, 600) ?? ""]
			: [];
	});
	return createReviewStep(db, original, {
		id: params.id,
		checks: params.checks,
		step: "check",
		at: params.at,
		after: params.after,
		replaces: true,
		version: instead
			? textOf(instead.metadata?.reviewVersion, 4000)
			: `commits ${[...commits].sort().join(", ")}`,
		evidence: `${params.evidence ?? ""}${
			faults.length
				? `\n\nAn earlier Check found this fault, and nothing confirmed that it is gone. Confirm it:\n${faults
						.filter(Boolean)
						.map((fault) => `- ${fault}`)
						.join("\n")
						.slice(0, 2500)}`
				: ""
		}`,
		posted: postedReviewFindings(original),
		excludedSession: {
			sessionId: textOf(reviewExcludedSessionId, 300),
			sessionKey: textOf(reviewExcludedSessionKey, 300),
		},
		excludedLane: textOf((instead ?? last)?.metadata?.reviewExcludedLane, 300),
	});
}

/** How long after it was cancelled the sweep still replaces a Check. */
const REPLACE_WITHIN_MS = 7 * 24 * 3_600_000;

/** Only a verdict completes these; other Work completes at its Check deadline. */
const NEVER_LAPSES = ["high", "critical"] as const;

/** Work that may need another Check. */
async function originalsToRead(db: DbQueryClient, orgId: string, at: string) {
	const items = workItems;
	const open = db
		.select({ id: items.id })
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNull(items.reviewOfWorkItemId),
				sql`${jsonRead(items.metadata, ["publishedWithoutReview"], "json")} IS NOT NULL`,
			),
		);
	// Closed Work: only a cancelled Check can leave a commit without its verdict.
	const since = new Date(Date.parse(at) - REPLACE_WITHIN_MS).toISOString();
	const cancelled = db
		.selectDistinct({ id: sql<string>`${items.reviewOfWorkItemId}`.as("id") })
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "cancelled"),
				sql`${items.cancelledAt} >= ${since}`,
				sql`${items.reviewOfWorkItemId} IS NOT NULL`,
				sql`${jsonRead(items.metadata, ["coversPublished"], "json")} IS NOT NULL`,
			),
		);
	const awaited = alias(items, "awaited");
	const stranded = db
		.select({ id: items.id })
		.from(items)
		.innerJoin(
			awaited,
			and(
				eq(awaited.orgId, items.orgId),
				sql`${awaited.id} = ${items.reviewWorkItemId}`,
				sql`${awaited.reviewOfWorkItemId} = ${items.id}`,
				inArray(awaited.disposition, ["cancelled", "completed"]),
			),
		)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
			),
		);
	const rows = await Promise.all([open, cancelled, stranded]);
	return [...new Set(rows.flat().map((row) => row.id))];
}

/**
 * Give every published commit its verdict, whatever happened to its Check, and
 * high-risk Work another Check when the one it waits for ended without a verdict.
 * However a Check ended without one, this opens another, and points Work that
 * is handed in at a step that can still answer or returns it to its owner.
 * Returns how many Checks it opened.
 */
export async function openOwedPublishedChecks(
	db: DbQueryClient,
	params: { orgId: string; at: string; workItemId?: string },
): Promise<number> {
	const { orgId, at } = params;
	const ids = params.workItemId
		? [params.workItemId]
		: await originalsToRead(db, orgId, at);
	if (!ids.length) return 0;
	const checks = await getRunnerChecks(db, orgId);
	let opened = 0;
	for (const id of ids) {
		try {
			const original = await getScopedWorkItem(db, orgId, id);
			if (await openOwedCheck(db, original, checks, at)) opened++;
		} catch (error) {
			// It stays owed, and nothing closes the Work until the next sweep.
			console.warn("[published-check] replacement failed", {
				workItemId: id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return opened;
}

async function openOwedCheck(
	db: DbQueryClient,
	original: WorkItem,
	checks: RunnerChecks,
	at: string,
): Promise<boolean> {
	// A Check is a run too: a reopened task asks for none until it is started.
	if (isReopenedHold(original)) return false;
	const items = workItems;
	const comments = workItemComments;
	const { orgId, reviewWorkItemId: awaitedId } = original;
	const ledger = await publicationLedger(db, original);
	const { steps, open } = ledger;
	const awaited = awaitedId
		? await getScopedWorkItem(db, orgId, awaitedId).catch((error) => {
				if (!(error instanceof WorkFactoryError && error.code === "NOT_FOUND"))
					throw error;
				return undefined;
			})
		: undefined;
	const ended =
		awaited?.reviewOfWorkItemId === original.id &&
		(awaited.metadata?.reviewStep === "check" ||
			awaited.metadata?.reviewStep === "fix") &&
		(awaited.disposition === "cancelled" ||
			awaited.disposition === "completed") &&
		reviewStepState(awaited) === "ended";
	const waits =
		original.disposition === "accepted" &&
		!!original.handedInAt &&
		workReviewPolicy(original) === "check" &&
		awaited?.disposition !== "accepted";
	// The Check that the Work itself asked for is owed too, even when earlier
	// Checks already passed each commit.
	const owed =
		waits && ended && !ledger.owed.length && !open.length
			? coveredCommits(awaited)
			: ledger.owed;
	// Replace the ordinary Check when a verdict is required. With no Check
	// owed on a Fix that ended, its owner chooses what happens to the finding.
	const instead =
		waits &&
		ended &&
		!owed.length &&
		!open.length &&
		awaited.metadata?.reviewStep === "check" &&
		NEVER_LAPSES.some((risk) => risk === original.riskLevel)
			? awaited
			: undefined;
	const checkId = owed.length || instead ? crypto.randomUUID() : undefined;
	const stepId = checkId ?? open[0]?.id ?? null;
	const stepLabel = awaited?.metadata?.reviewStep === "fix" ? "Fix" : "Check";
	const ownerReason =
		waits && ended && !stepId
			? `Its ${stepLabel} ${awaited.disposition === "cancelled" ? "was cancelled" : "ended"} without an answer.`
			: undefined;
	if (!checkId && (!waits || (!stepId && !ownerReason))) return false;
	const delivery =
		checkId && original.handedInAttemptId
			? await latestReviewDelivery(db, original)
			: undefined;
	const unanswered = instead
		? noOpenCheck(db, original)
		: sql`NOT EXISTS (SELECT 1 FROM work_items answering
		WHERE answering.org_id = ${orgId}
		AND answering.parent_work_item_id = ${original.id}
		AND answering.review_of_work_item_id = ${original.id}
		AND answering.disposition = 'accepted'
		AND EXISTS (SELECT 1 FROM jsonb_array_elements_text(
			coalesce(${jsonRead(sql`answering.metadata`, ["coversPublished"], "json")}, '[]'::jsonb)) covered(sha)
			WHERE ${anyIds(sql`covered.sha`, owed)}))`;
	// The update below locks the Work, and this insert then reads again, so two
	// sweeps at once cannot both open a Check.
	const locked = sql`${items}.xmin = pg_current_xact_id_if_assigned()::xid`;
	const note = ownerReason
		? `${ownerReason} The accountable owner can close the Work or request another Check.`
		: instead
			? `Check ${instead.id} ended without a verdict. Check ${checkId} replaces it. To close a Check without a verdict, complete it with a note.`
			: checkId
				? `No verdict stands for published commits ${owed.join(", ")}: their last Check, or the Fix it asked for, ended without an answer. Check ${checkId} replaces it. To close a Check without a verdict, complete it with a note.`
				: `The step this Work waited for ended without an answer. The Work now waits for Work ${stepId}, which covers another published change of it.`;
	const nextStepIsOpen = stepId ? reviewStepIsOpen(orgId, stepId) : sql`true`;
	const recorded = sql`${locked} AND ${nextStepIsOpen}`;
	const [updated] = await db.batch([
		db
			.update(items)
			.set(
				waits
					? {
							reviewWorkItemId: stepId,
							reviewDueAt: stepId ? reviewDue(at, checks) : null,
							...(ownerReason
								? {
										metadata: jsonWrite(
											items.metadata,
											["reviewOwnerWaitReason"],
											ownerReason,
										),
									}
								: awaitedId &&
									  original.metadata?.reviewExtraCheckId === awaitedId
									? {
											metadata: jsonWrite(
												items.metadata,
												["reviewExtraCheckId"],
												stepId,
											),
										}
									: {}),
							updatedAt: at,
							version: original.version + 1,
						}
					: { updatedAt: sql`${items.updatedAt}` },
			)
			.where(
				and(
					eq(items.orgId, orgId),
					eq(items.id, original.id),
					eq(items.version, original.version),
					eq(items.disposition, original.disposition),
					checkId ? unanswered : nextStepIsOpen,
				),
			)
			.returning({ id: items.id }),
		...(checkId
			? [
					...reviewProjectStatements(db, original, at),
					replacementCheck(db, original, {
						id: checkId,
						commits: owed,
						steps,
						checks,
						at,
						after: sql`${locked} AND ${unanswered}`,
						evidence: delivery ? originalEvidence(delivery) : undefined,
						instead,
					}),
				]
			: []),
		reviewEvent(db, {
			item: original,
			system: true,
			actorId: "published-check",
			at,
			event: ownerReason ? "work.review_owner_needed" : "work.review_queued",
			changesItem: waits ? "matched" : false,
			after: recorded,
			payload: { reviewWorkItemId: stepId, reason: note },
		}),
		db
			.insert(
				comments,
				"id",
				"orgId",
				"workItemId",
				"authorType",
				"body",
				"createdAt",
			)
			.select(
				db
					.select({
						id: sql<string>`${`${original.id}:published-check:${stepId ?? awaitedId}`}`.as(
							"id",
						),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<"system">`'system'`.as("author_type"),
						body: sql<string>`${note.slice(0, 4000)}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(
						and(eq(items.orgId, orgId), eq(items.id, original.id), recorded),
					),
			)
			.onConflictDoNothing(),
	]);
	if (!updated.length) return false;
	announceCommittedWorkItemChange(orgId, original.id);
	if (stepId) announceCommittedWorkItemChange(orgId, stepId);
	return !!checkId;
}
