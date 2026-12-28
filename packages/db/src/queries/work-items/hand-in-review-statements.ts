import {
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DbQueryClient } from "../../query-client";
import type { WorkAttempt } from "../../schema/work-attempts";
import { type WorkItem } from "../../schema/work-items";
import { checkRunComment, type ReviewVerdict } from "./check-statements";
import type { liveReviewReceiptOf } from "./deploy-blocks";
import { buildDetachedReviewFixStepStatement } from "./hand-in-detached-review-fix-statement";
import {
	originalEvidence,
	repairedFault,
	resultVersionOf,
	sessionOf,
} from "./hand-in-delivery";
import {
	classifyReviewFindings,
	postedReviewFindings,
	reviewDue,
	type ReviewFinding,
	reviewRoundCap,
} from "./review-findings";
import { reviewEvent } from "./review-event";
import type { HandInCheck } from "./publish-review";
import { replacementCheck } from "./owed-published-checks";
import {
	coveredCommits,
	type PublicationStep,
} from "./published-without-review";
import { createReviewStep } from "./review-steps";
import { textOf } from "./review-verification";
import { ownerOnlyCompletionProblem } from "./work-review-policy";

export function buildDetachedReviewFixStatement(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		parent: WorkItem;
		checks: RunnerChecks;
		at: string;
		winner: SQL;
		verdict: ReviewVerdict;
		summary?: string;
		publishedCheck: boolean;
	},
) {
	const { verdict, summary, ...step } = params;
	const failure =
		[...verdict.findings.map((finding) => `- ${finding}`), verdict.evidence]
			.filter(Boolean)
			.join("\n") || summary;
	return buildDetachedReviewFixStepStatement(db, {
		...step,
		failure,
		urgent: verdict.urgent,
	});
}

export function buildHandInReviewStatements(
	db: DbQueryClient,
	params: {
		item: WorkItem;
		parent: WorkItem;
		attempt: WorkAttempt;
		checks: RunnerChecks;
		at: string;
		winner: SQL;
		verdict: ReviewVerdict | undefined;
		/** The recorded deployment of the revision a live verdict observed. */
		liveReceipt?: ReturnType<typeof liveReviewReceiptOf>;
		summary?: string;
		handInCheck: HandInCheck;
		/** What the parent still waits for after this step. */
		next?: {
			id: string;
			/** No open step answers for these commits, so this one is created. */
			owed?: { commits: string[]; steps: PublicationStep[] };
		};
	},
): {
	statements: BatchItem<"sqlite">[];
	passParent?: WorkItem;
	checkId?: string | null;
} {
	const { item, parent, attempt, checks, at, winner, verdict } = params;
	const items = workItems;
	const check = verdict !== undefined;
	const reviewFailed = verdict?.verdict === "fail";
	// A Fix whose delivery already passed its Check needs no second one.
	const passed = check
		? verdict.verdict === "pass"
		: !!params.handInCheck.passedById;
	const { next } = params;
	const nextStepId = next?.id;
	const finished = passed && !nextStepId;
	const posted = check ? postedReviewFindings(parent) : [];
	const sorted = verdict
		? classifyReviewFindings(
				verdict.findings,
				posted,
				parent.reviewRound + 1,
				verdict.evidence,
			)
		: undefined;
	const statements: BatchItem<"sqlite">[] = [];
	const ownerCloseout = finished
		? ownerOnlyCompletionProblem(parent, checks)
		: undefined;
	const round = parent.reviewRound + (reviewFailed ? 1 : 0);
	// The last allowed failed check asks the maker to rethink instead of
	// patching again; a failed check after that rethink waits on the owner.
	const maxRounds = reviewRoundCap(parent);
	const rethink = reviewFailed && round === maxRounds;
	const escalated = round > maxRounds;
	const openStepId = check ? undefined : params.handInCheck.openStepId;
	const stepId = passed
		? (nextStepId ?? null)
		: !check && escalated
			? null
			: (openStepId ?? crypto.randomUUID());
	const followUp = check ? "fix" : "check";
	const comments = workItemComments;
	const checkRound = parent.reviewRound + 1;
	const checkedVersion =
		textOf(item.metadata?.reviewVersion, 1000) ?? verdict?.coversVersion;
	const fresh = sorted?.fresh ?? [];
	const stillOpen = sorted?.stillOpen ?? [];
	const preExisting = sorted?.preExisting ?? [];
	const findings = [...posted, ...fresh, ...preExisting].slice(-100);
	const blocking = [...stillOpen, ...fresh];
	const listed = (list: readonly ReviewFinding[]) =>
		list.map((f) => `- ${f.id}: ${f.text}`).join("\n");
	if (check) {
		const note = [
			passed
				? `Check round ${checkRound} passed${checkedVersion ? ` on version ${checkedVersion}` : ""}. ${nextStepId ? `This Work also waits for Work ${nextStepId}, which covers another published change of it.` : `Rounds to pass: ${checkRound}.`}`
				: `Check round ${checkRound} failed${checkedVersion ? ` on version ${checkedVersion}` : ""}.`,
			parent.metadata?.shipAndVerify ? verdict.evidence : "",
			fresh.length
				? `${passed ? "Noted, not blocking" : "New findings"}:\n${listed(fresh)}`
				: "",
			stillOpen.length && !passed
				? `Still open: ${stillOpen.map((f) => f.id).join(", ")}.`
				: "",
			preExisting.length
				? `Pre-existing, noted and not a reason to fail this Work:\n${listed(preExisting)}`
				: "",
			rethink
				? `That is ${maxRounds} failed checks. Instead of another fix round, the maker is asked to rethink the approach in Work ${stepId}.`
				: "",
		]
			.filter(Boolean)
			.join("\n\n");
		statements.push(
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
							id: sql<string>`${attempt.id + ":findings"}`.as("id"),
							orgId: items.orgId,
							workItemId: items.id,
							authorType: sql<"system">`'system'`.as("author_type"),
							body: sql<string>`${note.slice(0, 4000)}`.as("body"),
							createdAt: sql<string>`${at}`.as("created_at"),
						})
						.from(items)
						.where(
							and(
								eq(items.orgId, parent.orgId),
								eq(items.id, parent.id),
								passed ? eq(items.version, parent.version) : undefined,
								winner,
							),
						),
				)
				.onConflictDoNothing(),
		);
	}
	if (reviewFailed) {
		const relations = workItemRelations;
		if (escalated)
			statements.push(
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
								id: sql<string>`${attempt.id + ":escalated"}`.as("id"),
								orgId: items.orgId,
								workItemId: items.id,
								authorType: sql<"system">`'system'`.as("author_type"),
								body: sql<string>`${`The check after the rethink also failed (${round} failed checks). Work owner ${parent.accountableOwnerId} must review the findings and decide how to proceed with fix Work ${stepId}.`}`.as(
									"body",
								),
								createdAt: sql<string>`${at}`.as("created_at"),
							})
							.from(items)
							.where(
								and(
									eq(items.orgId, parent.orgId),
									eq(items.id, parent.id),
									winner,
								),
							),
					)
					.onConflictDoNothing(),
			);
		statements.push(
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
							id: sql<string>`${attempt.id + ":"} || ${relations.toWorkItemId}`.as(
								"id",
							),
							orgId: relations.orgId,
							workItemId: relations.toWorkItemId,
							authorType: sql<"system">`'system'`.as("author_type"),
							body: sql<string>`${`The independent check of dependency ${parent.id} failed. Follow fix Work ${stepId}.`}`.as(
								"body",
							),
							createdAt: sql<string>`${at}`.as("created_at"),
						})
						.from(relations)
						.where(
							and(
								eq(relations.orgId, parent.orgId),
								eq(relations.fromWorkItemId, parent.id),
								eq(relations.relationType, "blocks"),
								winner,
								sql`EXISTS (SELECT 1 FROM work_attempts dependent
					WHERE dependent.org_id = ${relations.orgId} AND dependent.work_item_id = ${relations.toWorkItemId})`,
							),
						),
				)
				.onConflictDoNothing(),
		);
	}
	const lastVerdict = verdict
		? {
				verdict: verdict.verdict,
				round: checkRound,
				version: checkedVersion ?? null,
				checkWorkItemId: item.id,
				...(parent.metadata?.shipAndVerify
					? { receipt: params.liveReceipt }
					: {}),
				at,
			}
		: undefined;
	statements.push(
		db
			.update(items)
			.set({
				reviewRound: round,
				reviewWorkItemId: stepId,
				reviewDueAt: finished ? null : reviewDue(at, checks),
				disposition: finished && !ownerCloseout ? "completed" : "accepted",
				completedAt: finished && !ownerCloseout ? at : null,
				...(ownerCloseout ? { handedInAt: null, handedInAttemptId: null } : {}),
				...(lastVerdict
					? {
							metadata: {
								...parent.metadata,
								reviewFindings: findings,
								reviewMaxRounds: maxRounds,
								reviewLastVerdict: lastVerdict,
								...(finished ? { reviewRoundsToPass: checkRound } : {}),
								// The owner's extra Check goes on with the next step.
								...(nextStepId &&
								parent.metadata?.reviewExtraCheckId === item.id
									? { reviewExtraCheckId: nextStepId }
									: {}),
							},
						}
					: {}),
				updatedAt: at,
				version: sql`${items.version} + 1`,
			})
			.where(
				and(
					eq(items.orgId, parent.orgId),
					eq(items.id, parent.id),
					eq(items.reviewWorkItemId, item.id),
					eq(items.disposition, "accepted"),
					// Completion permission was evaluated against this revision.
					passed ? eq(items.version, parent.version) : undefined,
					winner,
				),
			),
	);
	statements.push(
		reviewEvent(db, {
			item: parent,
			attempt,
			at,
			event: ownerCloseout
				? "work.completion_required"
				: finished
					? "work.completed"
					: reviewFailed
						? "work.review_failed"
						: "work.review_queued",
			after: finished
				? sql`${winner} AND ${items.reviewWorkItemId} IS NULL`
				: winner,
			payload: {
				...(ownerCloseout ? { reason: ownerCloseout } : {}),
				reviewWorkItemId: stepId,
				reviewRound: round,
				...(lastVerdict
					? {
							checkRound,
							version: lastVerdict.version,
							findingIds: fresh.map((f) => f.id),
							stillOpen: stillOpen.map((f) => f.id),
							preExisting: preExisting.map((f) => f.id),
						}
					: {}),
				...(finished ? { roundsToPass: checkRound } : {}),
				...(rethink ? { rethink: true } : {}),
				reviewPolicy: parent.reviewPolicy,
				...(finished
					? {
							verification: {
								method: "check",
								evidenceRefs: [],
								reviewWorkItemId: params.handInCheck.passedById ?? item.id,
							},
						}
					: {}),
			},
		}),
	);
	const lastVersion = textOf(
		isRecord(parent.metadata?.reviewLastVerdict)
			? parent.metadata.reviewLastVerdict.version
			: undefined,
		1000,
	);
	if (stepId && !openStepId && !passed)
		statements.push(
			createReviewStep(db, parent, {
				checks,
				id: stepId,
				step: followUp,
				answers: coveredCommits(item),
				at,
				after: sql`review_work_item_id = ${stepId}`,
				excludedSession: followUp === "check" ? sessionOf(attempt) : undefined,
				excludedLane:
					followUp === "check" && item.executorType === "external_agent"
						? (item.executorId ?? undefined)
						: undefined,
				failure: rethink
					? `Findings from the ${maxRounds} checks (open now: ${blocking.map((f) => f.id).join(", ") || "none named"}):\n${listed(findings.filter((f) => !f.preExisting))}${verdict?.evidence ? `\n\nEvidence from the last check: ${verdict.evidence}` : ""}`
					: blocking.length
						? `The independent check found these unmet parts of the accepted outcome:\n${listed(blocking)}${verdict?.evidence ? `\n\nEvidence: ${verdict.evidence}` : ""}`
						: (verdict?.evidence ?? params.summary),
				evidence:
					followUp === "check"
						? `${originalEvidence(attempt)}${repairedFault(item)}`
						: undefined,
				version:
					followUp === "check"
						? resultVersionOf(attempt, params.handInCheck.commits)
						: undefined,
				published:
					followUp === "check" ? params.handInCheck.published : undefined,
				priorVersion: followUp === "check" ? lastVersion : undefined,
				posted: followUp === "check" ? postedReviewFindings(parent) : undefined,
				rethink,
				urgent: verdict?.urgent,
				hold: escalated,
			}),
		);
	if (next?.owed)
		statements.push(
			replacementCheck(db, parent, {
				...next.owed,
				id: next.id,
				checks,
				at,
				after: sql`review_work_item_id = ${next.id}`,
			}),
		);
	// D1 checks the parent fence before this batch writes. If the parent
	// changes between statements on Postgres, leave a visible recovery note.
	if (check && passed)
		statements.push(
			checkRunComment(db, {
				check: item,
				parentId: parent.id,
				attempt,
				at,
				after: sql`${winner} AND EXISTS (
				SELECT 1 FROM ${items} pending_parent
				WHERE pending_parent.id = ${parent.id} AND pending_parent.org_id = ${parent.orgId}
					AND pending_parent.disposition = 'accepted' AND pending_parent.review_work_item_id = ${item.id}
			)`,
				body: `Check ${item.id} passed. The checked Work changed during closeout and still needs review settlement.`,
			}),
		);
	return {
		statements,
		passParent: passed ? parent : undefined,
		checkId: check ? null : stepId,
	};
}
