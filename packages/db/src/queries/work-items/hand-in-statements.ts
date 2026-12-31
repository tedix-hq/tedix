import { liveObservationSha } from "@tedix/api-contract/utils/live-observation";
import type { BatchItem } from "drizzle-orm/batch";
import { sql, type SQL } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import type { DbQueryClient } from "../../query-client";
import { workItems } from "../../schema-pg/tables/work";
import type {
	WorkAttempt,
	WorkAttemptOutcome,
} from "../../schema/work-attempts";
import type { WorkItem } from "../../schema/work-items";
import {
	cannotJudgeStatements,
	failedCheckRunStatements,
	reviewVerdictOf,
} from "./check-statements";
import {
	WorkFactoryError,
	getScopedWorkItem,
	personStartHold,
} from "./factory-state";
import { liveReviewOpening, liveReviewReceiptOf } from "./deploy-blocks";
import { buildHandInItemStatements } from "./hand-in-item-statements";
import {
	buildDetachedReviewFixStatement,
	buildHandInReviewStatements,
} from "./hand-in-review-statements";
import { type HandInCheck, publishReviewEndStatements } from "./publish-review";
import {
	coveredCommits,
	publicationLedger,
	publishedWithoutReview,
	reviewStepIsOpen,
} from "./published-without-review";
import type { HandInReview } from "./review-level";
import { reviewEvent } from "./review-event";

/**
 * An unproved live verdict waits for the next release report and runs again.
 * Expired and failed runs count too. After this many, someone looks at it.
 */
const MAX_LIVE_PROOF_ATTEMPTS = 5;

export async function buildHandInStatements(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		attempt: WorkAttempt;
		outcome: WorkAttemptOutcome;
		at: string;
		winner: SQL;
		summary?: string;
		laneResult?: JsonValue;
		/** The level chosen from the result, with its one-line reason. */
		review?: HandInReview;
		checks: RunnerChecks;
		ownerCompletionAuthorized?: boolean;
		/** The Check of what this hands in. */
		handInCheck: HandInCheck;
	},
): Promise<{
	statements: BatchItem<"sqlite">[];
	passParent?: WorkItem;
	/** The Check that judges what this handed in, if any does. */
	checkId?: string | null;
	/** Must still hold when the settlement is written. */
	fence?: SQL;
}> {
	const { item, attempt, outcome, at, winner, checks } = params;
	if (item.disposition !== "accepted" && item.metadata?.reviewCompletionId)
		return { statements: [] };
	const succeeded = outcome === "succeeded" || outcome === "landed_unverified";
	const check = item.metadata?.reviewStep === "check";
	const reviewOf =
		item.reviewOfWorkItemId ?? (check ? item.parentWorkItemId : null);
	// The verdict, not the run outcome, decides a check. A run that crashed,
	// timed out or returned no verdict is a failed run only.
	let verdict =
		check && outcome === "succeeded"
			? reviewVerdictOf(params.laneResult, item.metadata?.reviewVersion)
			: undefined;
	const publishes = item.metadata?.reviewStep === "publish";
	const original =
		check && reviewOf
			? await getScopedWorkItem(db, item.orgId, reviewOf).catch(
					(error: unknown) => {
						if (error instanceof WorkFactoryError && error.code === "NOT_FOUND")
							return undefined;
						throw error;
					},
				)
			: undefined;
	if (
		personStartHold(item) &&
		(item.metadata?.shipAndVerify || item.metadata?.liveReviewSurface)
	)
		return { statements: [] };
	const surface = original?.metadata?.shipAndVerify;
	let liveReceipt: ReturnType<typeof liveReviewReceiptOf>;
	if (typeof surface === "string" && verdict) {
		const version = item.metadata?.reviewVersion;
		const commitSha =
			typeof version === "string" &&
			version.match(/^commits ([a-f0-9]{40})(?:, |$)/)?.[1];
		const { startedAt } = attempt;
		const observed = liveObservationSha(verdict.evidence);
		liveReceipt = observed
			? liveReviewReceiptOf(item.metadata, {
					surface,
					sha: observed,
					startedAt,
				})
			: undefined;
		const proved = observed
			? liveReceipt
			: verdict.verdict === "cannot_judge" &&
				liveReviewOpening(item.metadata, surface, startedAt);
		if (!commitSha || version !== item.metadata?.liveReviewVersion) {
			verdict = {
				verdict: "cannot_judge",
				findings: [],
				missing: "Record the landed commit for the live Check.",
			};
		} else if (!proved || verdict.deploy) {
			const unproved =
				observed && !liveReceipt
					? `No recorded ${surface} deployment proves that ${observed} was serving ${version} during this Check.`
					: undefined;
			verdict =
				attempt.attemptNumber <= MAX_LIVE_PROOF_ATTEMPTS
					? {
							verdict: "cannot_judge",
							findings: [],
							deploy: { commitSha, surface },
							missing: unproved,
						}
					: {
							verdict: "cannot_judge",
							findings: [],
							missing: `${unproved ? `${unproved} ` : ""}Reconcile the ${surface} serving revision with the Ship receipt for ${version} before retrying.`,
						};
		}
	}
	// A check of closed Work only records its verdict.
	const observe = check && item.metadata?.reviewMode === "observe";
	const detached =
		!original ||
		original.disposition !== "accepted" ||
		original.reviewWorkItemId !== item.id;
	// It answers for commits nobody reviewed before they were published, so it
	// owes its own verdict on them even when the original does not wait for it.
	const publishedCheck =
		check && !!original && !observe && coveredCommits(item).length > 0;
	let checkId: string | null = null;
	const statements: BatchItem<"sqlite">[] = [];
	if (
		succeeded &&
		(!check ||
			(verdict &&
				(verdict.verdict !== "cannot_judge" ||
					observe ||
					(detached && !publishedCheck)))) &&
		!item.handedInAt &&
		item.disposition === "accepted"
	) {
		const handIn = await buildHandInItemStatements(db, {
			...params,
			check,
			reviewOf,
			verdict,
		});
		statements.push(...handIn.statements);
		checkId = handIn.checkId;
	}

	if (publishes) {
		if (succeeded && reviewOf)
			statements.push(
				...publishReviewEndStatements(db, {
					review: item,
					parent: await getScopedWorkItem(db, item.orgId, reviewOf),
					attempt,
					verdict: reviewVerdictOf(params.laneResult),
					at,
					winner,
				}),
			);
		return { statements };
	}
	if (check && !verdict) {
		if (["failed", "rejected", "expired"].includes(outcome))
			statements.push(
				...(await failedCheckRunStatements(db, {
					check: item,
					parent: original,
					attempt,
					at,
					winner,
					summary: params.summary,
				})),
			);
		return { statements };
	}
	if (!reviewOf) return { statements, checkId };
	if (observe) {
		if (!verdict || !original) return { statements };
		statements.push(
			reviewEvent(db, {
				item: original,
				attempt,
				at,
				event: "work.check_observed",
				changesItem: false,
				after: winner,
				payload: {
					checkWorkItemId: item.id,
					verdict: verdict.verdict,
					wouldBlock: verdict.verdict !== "pass",
					evidence: verdict.evidence ?? null,
					findings: verdict.findings,
				},
			}),
		);
		return { statements };
	}
	if (!check && !succeeded) return { statements };
	const parent = check
		? original
		: await getScopedWorkItem(db, item.orgId, reviewOf);
	if (!parent) return { statements };
	const awaited =
		parent.disposition === "accepted" && parent.reviewWorkItemId === item.id;
	// The parent may start to wait for this step while it settles.
	const fence =
		!awaited && (publishedCheck || !check)
			? sql`NOT EXISTS (SELECT 1 FROM ${workItems}
				WHERE id = ${parent.id} AND org_id = ${parent.orgId}
					AND disposition = 'accepted' AND review_work_item_id = ${item.id})`
			: undefined;
	if (verdict?.verdict === "fail" && (!surface || publishedCheck))
		statements.push(
			buildDetachedReviewFixStatement(db, {
				item,
				parent,
				checks,
				at,
				winner,
				verdict,
				summary: params.summary,
				publishedCheck,
			}),
		);
	if (!awaited && !(publishedCheck && verdict?.verdict === "cannot_judge"))
		return { statements, fence };
	if (verdict?.verdict === "cannot_judge") {
		statements.push(
			...(await cannotJudgeStatements(db, {
				check: item,
				parent,
				attempt,
				at,
				winner,
				verdict,
				checks,
			})),
		);
		return { statements, fence };
	}

	// This verdict covers its own commits only. The parent closes once a verdict
	// stands for each published commit: a commit without one gets a Check here,
	// and every other step that is still open has its turn.
	const passed = check
		? verdict?.verdict === "pass"
		: !!params.handInCheck.passedById;
	const ledger =
		passed && (publishedWithoutReview(parent) || coveredCommits(item).length)
			? await publicationLedger(db, parent, {
					id: item.id,
					state: check ? "passed" : "ended",
				})
			: undefined;
	const openStep = ledger?.owed.length ? undefined : ledger?.open[0];
	const next = ledger?.owed.length
		? {
				id: crypto.randomUUID(),
				owed: { commits: ledger.owed, steps: ledger.steps },
			}
		: openStep;
	const review = buildHandInReviewStatements(db, {
		...params,
		parent,
		verdict,
		liveReceipt,
		next,
	});
	statements.push(...review.statements);
	return {
		statements,
		passParent: review.passParent,
		checkId: review.checkId,
		fence: openStep && reviewStepIsOpen(parent.orgId, openStep.id),
	};
}
