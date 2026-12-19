import type { BatchItem } from "drizzle-orm/batch";
import { and, eq, isNull, sql, type SQL } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import type {
	WorkAttempt,
	WorkAttemptOutcome,
} from "../../schema/work-attempts";
import {
	type WorkItem,
	workItems as d1WorkItems,
	workItemRelations as d1WorkItemRelations,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import { WorkFactoryError, getScopedWorkItem } from "./factory-state";
import {
	originalEvidence,
	resultVersionOf,
	sessionOf,
} from "./hand-in-delivery";
import type { HandInReview } from "./review-level";
import {
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import {
	reviewDue,
	reviewRoundCap,
	type ReviewFinding,
	postedReviewFindings,
	classifyReviewFindings,
} from "@tedix/db/queries/work-items/review-findings";
import {
	reviewVerdictOf,
	checkRunComment,
	failedCheckRunStatements,
	cannotJudgeStatements,
} from "@tedix/db/queries/work-items/check-statements";
import {
	textOf,
	settlementVerification,
	submittedVerificationRefs,
	reviewEvent,
	createReviewStep,
} from "@tedix/db/queries/work-items/review-steps";

/** The one-line reason an escalated hand-in shows on its item. */
function reviewReasonComment(
	db: DbQueryClient,
	params: { item: WorkItem; attempt: WorkAttempt; at: string; body: string },
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const { item, attempt, at } = params;
	return db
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
					id: sql<string>`${`${attempt.id}:review-level`}`.as("id"),
					orgId: items.orgId,
					workItemId: items.id,
					authorType: sql<"system">`'system'`.as("author_type"),
					body: sql<string>`${params.body.slice(0, 500)}`.as("body"),
					createdAt: sql<string>`${at}`.as("created_at"),
				})
				.from(items)
				.where(
					and(
						eq(items.orgId, item.orgId),
						eq(items.id, item.id),
						eq(items.version, item.version + 1),
						sql`handed_in_attempt_id = ${attempt.id}`,
					),
				),
		)
		.onConflictDoNothing();
}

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
	},
): Promise<{ statements: BatchItem<"sqlite">[]; passParent?: WorkItem }> {
	const { item, attempt, outcome, at, winner, checks } = params;
	if (item.disposition !== "accepted" && item.metadata?.reviewCompletionId)
		return { statements: [] };
	const items = coreTable(db, d1WorkItems);
	const succeeded = outcome === "succeeded" || outcome === "landed_unverified";
	const check = item.metadata?.reviewStep === "check";
	const reviewOf =
		item.reviewOfWorkItemId ?? (check ? item.parentWorkItemId : null);
	// The verdict, not the run outcome, decides a check. A run that crashed,
	// timed out or returned no verdict is a failed run only.
	const verdict =
		check && outcome === "succeeded"
			? reviewVerdictOf(params.laneResult, item.metadata?.reviewVersion)
			: undefined;
	// Findings are judged against what is already posted on the original.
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
	const posted = original ? postedReviewFindings(original) : [];
	const sorted =
		original && verdict && verdict.verdict !== "cannot_judge"
			? classifyReviewFindings(
					verdict.findings,
					posted,
					original.reviewRound + 1,
					verdict.evidence,
				)
			: undefined;
	const fixSucceeded = !check && succeeded;
	const reviewPassed = verdict?.verdict === "pass";
	const reviewFailed = verdict?.verdict === "fail";
	// A check of closed Work only records its verdict.
	const observe = check && item.metadata?.reviewMode === "observe";
	const detached =
		!original ||
		original.disposition !== "accepted" ||
		original.reviewWorkItemId !== item.id;
	const statements: BatchItem<"sqlite">[] = [];
	if (
		succeeded &&
		(!check ||
			(verdict &&
				(verdict.verdict !== "cannot_judge" || observe || detached))) &&
		!item.handedInAt &&
		item.disposition === "accepted"
	) {
		// A review step is never itself reviewed.
		const policy = check || reviewOf ? "none" : workReviewPolicy(item);
		const ownerCloseout =
			policy === "none" &&
			!check &&
			!reviewOf &&
			!params.ownerCompletionAuthorized
				? ownerOnlyCompletionProblem(item, checks)
				: undefined;
		const completes = policy === "none" && !ownerCloseout;
		const verification =
			completes && outcome === "succeeded"
				? settlementVerification(
						params.laneResult,
						await submittedVerificationRefs(db, attempt),
					)
				: settlementVerification(undefined);
		const needsCheck = policy === "check";
		const stepId = needsCheck ? crypto.randomUUID() : null;
		const reviewerId =
			policy === "approval"
				? item.reviewerType === "user"
					? item.reviewerId
					: item.accountableOwnerType === "user"
						? item.accountableOwnerId
						: null
				: null;
		if (policy === "approval" && !reviewerId)
			throw new WorkFactoryError(
				"NOT_READY",
				"Name a person as the accountable owner before handing in Work that requires approval",
			);
		statements.push(
			db
				.update(items)
				.set({
					reviewPolicy: policy,
					handedInAt: ownerCloseout ? null : at,
					handedInAttemptId: ownerCloseout ? null : attempt.id,
					reviewWorkItemId: completes ? null : stepId,
					reviewDueAt:
						completes || ownerCloseout ? null : reviewDue(at, checks),
					reviewerType: reviewerId ? "user" : null,
					reviewerId,
					disposition: completes ? "completed" : "accepted",
					completedAt: completes ? at : null,
					dispatchState: "held",
					...(verdict || needsCheck
						? {
								metadata: {
									...item.metadata,
									...(verdict ? { reviewVerdict: verdict } : {}),
									...(needsCheck ? { reviewMaxRounds: checks.maxRounds } : {}),
								},
							}
						: {}),
					version: sql`${items.version} + 1`,
					updatedAt: at,
				})
				.where(
					and(
						eq(items.id, item.id),
						eq(items.orgId, item.orgId),
						eq(items.version, item.version),
						eq(items.disposition, "accepted"),
						isNull(items.handedInAt),
						winner,
					),
				),
		);
		statements.push(
			reviewEvent(db, {
				item,
				attempt,
				at,
				event: ownerCloseout
					? "work.completion_required"
					: completes
						? "work.completed"
						: "work.handed_in",
				after: ownerCloseout
					? winner
					: sql`handed_in_attempt_id = ${attempt.id}`,
				payload: {
					...(ownerCloseout ? { reason: ownerCloseout } : {}),
					reviewPolicy: policy,
					reviewWorkItemId: stepId,
					...(verdict ? { verdict: verdict.verdict } : {}),
					...(params.review
						? {
								reviewReason: params.review.reason,
								reviewEvidence: params.review.evidence,
								unverifiedRounds: params.review.unverifiedRounds,
							}
						: {}),
					...(completes ? verification : {}),
				},
			}),
		);
		if (params.review && (policy === "approval" || needsCheck))
			statements.push(
				reviewReasonComment(db, {
					item,
					attempt,
					at,
					body: `${policy === "approval" ? "Needs approval" : "Sent to an independent check"}: ${params.review.reason}`,
				}),
			);
		if (stepId)
			statements.push(
				createReviewStep(db, item, {
					checks,
					id: stepId,
					step: "check",
					at,
					evidence: originalEvidence(attempt),
					version: resultVersionOf(attempt),
					posted: postedReviewFindings(item),
					after: sql`review_work_item_id = ${stepId}`,
					excludedSession: sessionOf(attempt),
					excludedLane:
						attempt.executorType === "external_agent"
							? item.executorId === "any-local"
								? attempt.externalSessionKey?.split(":", 1)[0]
								: (item.executorId ?? undefined)
							: undefined,
				}),
			);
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
	if (!reviewOf) return { statements };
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
					wouldBlock: !reviewPassed,
					evidence: verdict.evidence ?? null,
					findings: verdict.findings,
				},
			}),
		);
		return { statements };
	}
	if (!check && !fixSucceeded) return { statements };
	const parent = check
		? original
		: await getScopedWorkItem(db, item.orgId, reviewOf);
	if (!parent) return { statements };
	if (check && reviewFailed)
		statements.push(
			createReviewStep(db, parent, {
				checks,
				id: crypto.randomUUID(),
				step: "fix",
				at,
				detachedFromCheck: item.id,
				after: sql`${winner}
				AND (${items.disposition} = 'accepted' OR ${jsonRead(db, items.metadata, ["reviewCompletionId"])} IS NULL)
				AND (${items.disposition} <> 'accepted' OR ${items.reviewWorkItemId} IS NULL OR ${items.reviewWorkItemId} <> ${item.id})`,
				failure:
					[
						...verdict.findings.map((finding) => `- ${finding}`),
						verdict.evidence,
					]
						.filter(Boolean)
						.join("\n") || params.summary,
			}),
		);
	if (parent.disposition !== "accepted" || parent.reviewWorkItemId !== item.id)
		return { statements };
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
		return { statements };
	}

	const finished = check && reviewPassed;
	const ownerCloseout = finished
		? ownerOnlyCompletionProblem(parent, checks)
		: undefined;
	const round = parent.reviewRound + (check && reviewFailed ? 1 : 0);
	// The last allowed failed check asks the maker to rethink instead of
	// patching again; a failed check after that rethink waits on the owner.
	const maxRounds = reviewRoundCap(parent);
	const rethink = check && reviewFailed && round === maxRounds;
	const escalated = round > maxRounds;
	const stepId = finished || (!check && escalated) ? null : crypto.randomUUID();
	const followUp = check ? "fix" : "check";
	const comments = coreTable(db, d1WorkItemComments);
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
	if (check && verdict) {
		const note = [
			finished
				? `Check round ${checkRound} passed${checkedVersion ? ` on version ${checkedVersion}` : ""}. Rounds to pass: ${checkRound}.`
				: `Check round ${checkRound} failed${checkedVersion ? ` on version ${checkedVersion}` : ""}.`,
			fresh.length
				? `${finished ? "Noted, not blocking" : "New findings"}:\n${listed(fresh)}`
				: "",
			stillOpen.length && !finished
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
								finished ? eq(items.version, parent.version) : undefined,
								winner,
							),
						),
				)
				.onConflictDoNothing(),
		);
	}
	if (check && reviewFailed) {
		const relations = coreTable(db, d1WorkItemRelations);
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
	const lastVerdict =
		check && verdict
			? {
					verdict: verdict.verdict,
					round: checkRound,
					version: checkedVersion ?? null,
					checkWorkItemId: item.id,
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
					finished ? eq(items.version, parent.version) : undefined,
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
					: check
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
								reviewWorkItemId: item.id,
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
	if (stepId)
		statements.push(
			createReviewStep(db, parent, {
				checks,
				id: stepId,
				step: followUp,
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
				evidence: followUp === "check" ? originalEvidence(attempt) : undefined,
				version: followUp === "check" ? resultVersionOf(attempt) : undefined,
				priorVersion: followUp === "check" ? lastVersion : undefined,
				posted: followUp === "check" ? postedReviewFindings(parent) : undefined,
				rethink,
				hold: escalated,
			}),
		);
	// D1 checks the parent fence before this batch writes. If the parent
	// changes between statements on Postgres, leave a visible recovery note.
	if (finished)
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
	return { statements, passParent: finished ? parent : undefined };
}
