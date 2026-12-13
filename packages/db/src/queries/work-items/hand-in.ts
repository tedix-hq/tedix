import type { BatchItem } from "drizzle-orm/batch";
import {
	and,
	asc,
	eq,
	inArray,
	isNotNull,
	isNull,
	sql,
	type SQL,
} from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { RunnerChecks } from "@tedix/api-contract/schemas/runner-policy";
import { getRunnerChecks } from "../runner-policy";
import {
	containsCardSecret,
	CARD_SECRET_MESSAGE,
} from "@tedix/api-contract/utils/card-secrets";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	WorkAttemptSettlementSchema,
	workSettlementCommits,
} from "@tedix/api-contract/schemas/work-attempts";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite } from "../../core-store/dialect";
import { getWorkRunBlockWait } from "./run-block";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttempt,
	type WorkAttemptOutcome,
	type WorkItem,
	workItems as d1WorkItems,
	workAttempts as d1WorkAttempts,
	workItemRelations as d1WorkItemRelations,
	workItemComments as d1WorkItemComments,
} from "../../schema/work-items";
import {
	ACTIVE_ATTEMPT_STATES,
	WorkFactoryError,
	getScopedWorkItem,
} from "./factory-state";
import { announceCommittedWorkItemChange } from "../../core-store/work-change";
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
	noOpenCheck,
	createReviewStep,
	latestReviewDelivery,
} from "@tedix/db/queries/work-items/review-steps";

/**
 * The exact version of a delivered result: its commits, or the Attempt that
 * delivered it when the result is not code (a document, an operation).
 */
function resultVersionOf(attempt: WorkAttempt): string {
	const commits = [...deliveredCommits(attempt)].sort();
	return commits.length
		? `commits ${commits.join(", ")}`
		: `attempt ${attempt.id}`;
}

function deliveredCommits(attempt: WorkAttempt): Set<string> {
	const meta = attempt.metadata;
	const settlement = WorkAttemptSettlementSchema.safeParse(meta?.settlement);
	const commits = new Set<string>(
		settlement.success ? workSettlementCommits(settlement.data) : [],
	);
	const lane = isRecord(meta?.laneResult) ? meta.laneResult : {};
	if (typeof lane.commitSha === "string") commits.add(lane.commitSha);
	if (Array.isArray(lane.existingCommits))
		for (const sha of lane.existingCommits)
			if (typeof sha === "string") commits.add(sha);
	return commits;
}

/** What the reviewer needs from the original's recorded evidence, so it need not reach for live access. */
function originalEvidence(attempt: WorkAttempt): string {
	const meta = attempt.metadata;
	const lines: string[] = [];
	const commits = deliveredCommits(attempt);
	const lane = isRecord(meta?.laneResult) ? meta.laneResult : {};
	if (commits.size)
		lines.push(`Commits: ${[...commits].slice(0, 10).join(", ")}`);
	if (isRecord(lane.repositoryProof)) {
		const p = lane.repositoryProof;
		lines.push(
			`CI run: ${String(p.repository)} run ${String(p.runId)} (${String(p.workflowName)}) at ${String(p.commitSha)}`,
		);
	}
	const deployment = isRecord(meta?.repositoryLifecycle)
		? meta.repositoryLifecycle.deployment
		: undefined;
	if (isRecord(deployment) && deployment.status === "deployed")
		lines.push(
			`Deploy: ${String(deployment.surface)} at ${String(deployment.revision)} (${String(deployment.evidenceRef)})`,
		);
	if (Array.isArray(lane.evidenceRefs) && lane.evidenceRefs.length)
		lines.push(
			`Evidence refs: ${lane.evidenceRefs
				.filter((r) => typeof r === "string")
				.slice(0, 30)
				.join(", ")}`,
		);
	const unverified = textOf(lane.unverified, 1000);
	if (unverified)
		lines.push(`Not confirmed by the original run: ${unverified}`);
	return lines.length
		? `\n\nRecorded evidence from the original run:\n${lines.join("\n")}`
		: "";
}

const sessionOf = (attempt: WorkAttempt) => ({
	sessionId: attempt.executorSessionId,
	sessionKey: attempt.externalSessionKey,
});

/**
 * Independence is a different session (a fresh context), not a different
 * runner identity: one identity can cover every model on a machine, and an
 * organization with one runner must still be able to review its own Work.
 */
export function isReviewExcludedSession(
	item: Pick<WorkItem, "metadata">,
	executor: { sessionId?: string | null; sessionKey?: string | null },
): boolean {
	const m = item.metadata;
	return (
		(!!executor.sessionId &&
			m?.reviewExcludedSessionId === executor.sessionId) ||
		(!!executor.sessionKey &&
			m?.reviewExcludedSessionKey === executor.sessionKey)
	);
}

export function awaitsEscalatedReviewDecision(item: WorkItem) {
	const policy = workReviewPolicy(item);
	return (
		item.disposition === "accepted" &&
		item.handedInAt &&
		!item.reviewOfWorkItemId &&
		!item.metadata?.reviewStep &&
		policy === "check" &&
		item.reviewRound > reviewRoundCap(item) &&
		(!item.reviewWorkItemId ||
			item.reviewWorkItemId !== item.metadata?.reviewExtraCheckId)
	);
}

export async function decideEscalatedWorkReview(
	db: DbQueryClient,
	item: WorkItem,
	actorId: string,
	decision: { action: "close" | "recheck"; reason: string },
	at: string,
) {
	if (
		item.accountableOwnerType !== "user" ||
		item.accountableOwnerId !== actorId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Only the accountable owner can decide",
		);
	if (!awaitsEscalatedReviewDecision(item))
		throw new WorkFactoryError(
			"NOT_READY",
			"Work is not waiting for an escalated review decision",
		);

	const checks = await getRunnerChecks(db, item.orgId);
	const pending = item.reviewWorkItemId
		? await getScopedWorkItem(db, item.orgId, item.reviewWorkItemId)
		: undefined;
	if (
		pending &&
		(pending.reviewOfWorkItemId !== item.id ||
			pending.metadata?.reviewStep !== "fix" ||
			(pending.disposition !== "completed" &&
				pending.disposition !== "cancelled" &&
				(pending.disposition !== "accepted" ||
					pending.dispatchState !== "held")))
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Wait for the current review or fix to finish",
		);
	const heldFix = pending?.disposition === "accepted" ? pending : undefined;

	const recheck = decision.action === "recheck";
	const delivery = recheck ? await latestReviewDelivery(db, item) : undefined;
	if (recheck && !delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The delivery Attempt could not be found",
		);

	const version = delivery ? resultVersionOf(delivery) : undefined;
	const lastVerdict = item.metadata?.reviewLastVerdict;
	const priorVersion = isRecord(lastVerdict)
		? textOf(lastVerdict.version, 1000)
		: undefined;
	const items = coreTable(db, d1WorkItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const decisionId = crypto.randomUUID();
	const checkId = recheck ? decisionId : null;
	const noActiveAttempt = (workItemId: string) => sql`NOT EXISTS (
		SELECT 1 FROM ${attempts}
		WHERE ${and(
			eq(attempts.orgId, item.orgId),
			eq(attempts.workItemId, workItemId),
			inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
			sql`(${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${at})`,
		)}
	)`;
	const changed = sql`${jsonRead(db, items.metadata, ["reviewOwnerDecisionId"])} = ${decisionId}`;
	const [updated] = await db.batch([
		db
			.update(items)
			.set({
				disposition: recheck ? "accepted" : "completed",
				completedAt: recheck ? null : at,
				reviewWorkItemId: checkId,
				reviewDueAt: recheck ? reviewDue(at, checks) : null,
				metadata: {
					...item.metadata,
					reviewOwnerDecisionId: decisionId,
					reviewExtraCheckId: checkId,
				},
				updatedAt: at,
				version: item.version + 1,
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, item.version),
					noOpenCheck(db, item),
					noActiveAttempt(item.id),
					heldFix
						? sql`EXISTS (
				SELECT 1 FROM ${items} fix
				WHERE fix.org_id = ${item.orgId} AND fix.id = ${heldFix.id}
				AND fix.version = ${heldFix.version} AND fix.dispatch_state = 'held'
				AND ${noActiveAttempt(heldFix.id)}
			)`
						: undefined,
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			actorId,
			at,
			after: changed,
			event: recheck ? "work.review_queued" : "work.completed",
			payload: {
				ownerDecision: decision.action,
				reason: decision.reason,
				reviewRound: item.reviewRound,
				reviewWorkItemId: checkId,
				deliveryAttemptId: delivery?.id ?? null,
				cancelledFixWorkItemId: heldFix?.id ?? null,
			},
		}),
		...(checkId && delivery
			? [
					createReviewStep(db, item, {
						checks,
						id: checkId,
						step: "check",
						at,
						after: changed,
						excludedSession: sessionOf(delivery),
						excludedLane:
							delivery.executorType === "external_agent"
								? (delivery.executorId ?? undefined)
								: undefined,
						version,
						priorVersion: priorVersion === version ? undefined : priorVersion,
						posted: postedReviewFindings(item),
						evidence: originalEvidence(delivery),
					}),
				]
			: []),
		...(heldFix
			? [
					db
						.update(items)
						.set({
							disposition: "cancelled",
							cancelledAt: at,
							updatedAt: at,
							version: heldFix.version + 1,
							metadata: jsonWrite(
								db,
								items.metadata,
								["reviewOwnerDecisionId"],
								decisionId,
							),
						})
						.where(
							and(
								eq(items.orgId, item.orgId),
								eq(items.id, heldFix.id),
								eq(items.version, heldFix.version),
								sql`EXISTS (SELECT 1 FROM ${items} WHERE ${items.orgId} = ${item.orgId}
					AND ${items.id} = ${item.id} AND ${changed})`,
							),
						),
					reviewEvent(db, {
						item: heldFix,
						actorId,
						at,
						after: changed,
						event: "work.cancelled",
						payload: { reason: decision.reason, sourceWorkItemId: item.id },
					}),
				]
			: []),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"Work changed or has an active Attempt or Check",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	if (checkId) announceCommittedWorkItemChange(item.orgId, checkId);
	if (heldFix) announceCommittedWorkItemChange(item.orgId, heldFix.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

/** Offer a fresh observation of a closed delivery, keeping its closeout intact. */
export async function openHistoricalWorkCheck(
	db: DbQueryClient,
	source: WorkItem,
	actorId: string,
	at: string,
	reason?: string,
) {
	const checks = await getRunnerChecks(db, source.orgId);
	const items = coreTable(db, d1WorkItems);
	if (source.disposition !== "completed" && source.disposition !== "cancelled")
		throw new WorkFactoryError(
			"NOT_READY",
			"Historical Checks require closed Work",
		);
	const parent =
		source.reviewOfWorkItemId && source.metadata?.reviewStep === "check"
			? await getScopedWorkItem(db, source.orgId, source.reviewOfWorkItemId)
			: source;
	if (
		parent.disposition !== "completed" ||
		parent.reviewOfWorkItemId ||
		parent.metadata?.reviewStep ||
		!parent.handedInAttemptId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"Historical Checks require a completed delivery",
		);

	const delivery = await latestReviewDelivery(db, parent);
	if (!delivery)
		throw new WorkFactoryError(
			"NOT_READY",
			"The completed delivery Attempt could not be found",
		);

	const id = crypto.randomUUID();
	const [opened] = await db.batch([
		createReviewStep(db, parent, {
			checks,
			id,
			step: "check",
			at,
			after: sql`${items.version} = ${parent.version} AND ${items.disposition} = 'completed'`,
			observe: true,
			version: resultVersionOf(delivery),
			evidence: originalEvidence(delivery),
			excludedSession: sessionOf(delivery),
			posted: postedReviewFindings(parent),
		}).returning({ id: items.id }),
		reviewEvent(db, {
			item: parent,
			actorId,
			event: "work.historical_check_opened",
			at,
			changesItem: false,
			after: sql`EXISTS (SELECT 1 FROM ${items} check_item WHERE check_item.id = ${id} AND check_item.org_id = ${parent.orgId})`,
			payload: {
				checkWorkItemId: id,
				sourceWorkItemId: source.id,
				deliveryAttemptId: delivery.id,
				...(reason ? { reason } : {}),
			},
		}),
	]);
	if (opened.length) {
		announceCommittedWorkItemChange(parent.orgId, parent.id);
		announceCommittedWorkItemChange(parent.orgId, id);
		return getScopedWorkItem(db, parent.orgId, id);
	}

	const [existing] = await db
		.select({ id: items.id })
		.from(items)
		.where(
			and(
				eq(items.orgId, parent.orgId),
				eq(items.parentWorkItemId, parent.id),
				eq(items.reviewOfWorkItemId, parent.id),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
			),
		)
		.limit(1);
	if (existing) return getScopedWorkItem(db, parent.orgId, existing.id);
	throw new WorkFactoryError(
		"NOT_READY",
		"The delivery changed or already has an open Check",
	);
}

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

export async function sendBackWorkHandIn(
	db: DbQueryClient,
	item: WorkItem,
	params: { reviewerId: string; expectedVersion: number; reason: string },
) {
	const reason = params.reason.trim();
	if (!reason || reason.length > 4000)
		throw new WorkFactoryError(
			"ACCEPTANCE_REQUIRED",
			"Enter a reason to send Work back",
		);
	if (containsCardSecret(reason))
		throw new WorkFactoryError("ACCEPTANCE_REQUIRED", CARD_SECRET_MESSAGE);
	if (
		item.version !== params.expectedVersion ||
		item.disposition !== "accepted" ||
		!item.handedInAt ||
		item.reviewPolicy !== "approval" ||
		item.reviewOfWorkItemId ||
		item.reviewerType !== "user" ||
		item.reviewerId !== params.reviewerId
	)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in is no longer awaiting your review",
		);

	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const at = new Date().toISOString();
	const commentId = crypto.randomUUID();
	const recorded = sql`${jsonRead(db, items.metadata, ["handInFeedback", "commentId"])} = ${commentId}`;
	const [updated] = await db.batch([
		db
			.update(items)
			.set({
				handedInAt: null,
				handedInAttemptId: null,
				reviewDueAt: null,
				reviewWorkItemId: null,
				dispatchState: item.executorId ? "ready" : null,
				metadata: {
					...item.metadata,
					handInFeedback: {
						commentId,
						reason,
						attemptId: item.handedInAttemptId,
						at,
					},
				},
				version: item.version + 1,
				updatedAt: at,
			})
			.where(
				and(
					eq(items.orgId, item.orgId),
					eq(items.id, item.id),
					eq(items.version, params.expectedVersion),
					eq(items.disposition, "accepted"),
					isNotNull(items.handedInAt),
					eq(items.reviewPolicy, "approval"),
					eq(items.reviewerType, "user"),
					eq(items.reviewerId, params.reviewerId),
				),
			)
			.returning({ id: items.id }),
		reviewEvent(db, {
			item,
			reviewedAttemptId: item.handedInAttemptId,
			actorId: params.reviewerId,
			event: "work.hand_in_sent_back",
			at,
			after: recorded,
			payload: { handedInAttemptId: item.handedInAttemptId, commentId, reason },
		}),
		db
			.insert(
				comments,
				"id",
				"orgId",
				"workItemId",
				"authorType",
				"authorId",
				"body",
				"createdAt",
			)
			.select(
				db
					.select({
						id: sql<string>`${commentId}`.as("id"),
						orgId: items.orgId,
						workItemId: items.id,
						authorType: sql<"user">`'user'`.as("author_type"),
						authorId: sql<string>`${params.reviewerId}`.as("author_id"),
						body: sql<string>`${`Sent back for changes: ${reason}`}`.as("body"),
						createdAt: sql<string>`${at}`.as("created_at"),
					})
					.from(items)
					.where(
						and(eq(items.orgId, item.orgId), eq(items.id, item.id), recorded),
					),
			),
	]);
	if (!updated.length)
		throw new WorkFactoryError(
			"NOT_READY",
			"This hand-in changed before it could be sent back",
		);
	announceCommittedWorkItemChange(item.orgId, item.id);
	return getScopedWorkItem(db, item.orgId, item.id);
}

export function blockingWorkItem(item: SQL) {
	return sql`${item}.disposition NOT IN ('completed', 'cancelled')
		AND (${item}.handed_in_at IS NULL OR ${item}.review_policy = 'approval')`;
}

export function workReviewWaitDetail(
	item: WorkItem,
	checkExecutorId?: string,
	/** The open Check's current prerequisite. */
	checkWait?: string,
): string | undefined {
	if (!item.handedInAt || item.disposition !== "accepted") return;
	if (workReviewPolicy(item) === "approval")
		return `Handed in. Waiting on ${item.reviewerId} for approval by ${item.reviewDueAt}.`;
	if (awaitsEscalatedReviewDecision(item))
		return `Handed in. The check after a rethink failed. The accountable owner can run tedix work decide-review ${item.id} close --reason "<reason>" or use recheck in place of close.`;
	if (!item.reviewWorkItemId || !item.reviewDueAt)
		return "Handed in. Waiting for an independent Check to be assigned.";
	if (checkWait && !checkExecutorId)
		return `Handed in. Check ${item.reviewWorkItemId}: ${checkWait}.`;
	return checkExecutorId
		? `Handed in. Waiting on ${checkExecutorId} for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`
		: `Handed in. Waiting on an independent executor for Work ${item.reviewWorkItemId} by ${item.reviewDueAt}.`;
}

/** A missed review deadline records a comment and preserves the Check's current wait. */
export async function recordOverdueWorkReviews(
	db: DbQueryClient,
	orgId: string,
	at: string,
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	// Each notice is keyed by its specific review deadline.
	const overdue = await db
		.select()
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				eq(items.disposition, "accepted"),
				isNotNull(items.handedInAt),
				sql`${items.reviewDueAt} < ${at}`,
				sql`NOT EXISTS (
					SELECT 1 FROM work_item_comments c
					WHERE c.id = ${items.id} || ':review-overdue:' || ${items.reviewDueAt}
				)`,
			),
		)
		.orderBy(asc(items.reviewDueAt), asc(items.id))
		.limit(100);
	for (const item of overdue) {
		const check =
			item.reviewWorkItemId &&
			workReviewPolicy(item) === "check" &&
			!awaitsEscalatedReviewDecision(item)
				? await getScopedWorkItem(db, orgId, item.reviewWorkItemId).catch(
						() => null,
					)
				: null;
		let action = "";
		if (
			check?.disposition === "accepted" &&
			check.metadata?.reviewStep === "check"
		) {
			const attempts = coreTable(db, d1WorkAttempts);
			const [active] = await db
				.select({ id: attempts.id })
				.from(attempts)
				.where(
					and(
						eq(attempts.orgId, orgId),
						eq(attempts.workItemId, check.id),
						inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
						sql`(${attempts.expiresAt} IS NULL OR ${attempts.expiresAt} > ${at})`,
					),
				)
				.limit(1);
			if (active) continue;
			const parked = await getWorkRunBlockWait(db, orgId, check.id, at);
			action = parked
				? ` The Check ${check.id} is waiting: ${parked}.`
				: check.dispatchState === "held"
					? ` The Check ${check.id} is held.`
					: ` The Check ${check.id} remains available to the dispatcher.`;
		}
		await db
			.insert(comments)
			.values({
				id: `${item.id}:review-overdue:${item.reviewDueAt}`,
				orgId,
				workItemId: item.id,
				authorType: "system",
				body: `Review overdue. ${workReviewWaitDetail(item)}${action}`,
				createdAt: at,
			})
			.onConflictDoNothing();
	}
	return overdue.length;
}
