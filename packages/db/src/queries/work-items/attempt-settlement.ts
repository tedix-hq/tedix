import { reviewProjectStatements } from "./review-steps";
import { sameOutcome } from "@tedix/api-contract/utils/quoted-billing-answers";
import {
	WorkRunBlockSchema,
	type WorkRunBlock,
} from "@tedix/api-contract/schemas/work-run-block";
import { and, eq, sql } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import {
	announceCommittedWorkItemChange,
	noteWorkItemChange,
} from "../../core-store/work-change";
import type { DbQueryClient } from "../../query-client";
import type { WorkAttempt } from "../../schema/work-attempts";
import { workEvents, workItems } from "../../schema-pg/tables/work";
import type { WorkItem } from "../../schema/work-items";
import { getRunnerChecks } from "../runner-policy";
import {
	attemptSessionEditedWork,
	getAuthoritativeWorkItemAttempt,
	tediTaskTextChanged,
	workEditsPreservedOutcome,
} from "./attempt-authority";
import { buildAttemptOutcomeInsert } from "./attempt-outcome-insert";
import { getWorkAttemptRepositoryAdmission } from "./attempt-repository";
import { buildAttemptSettlementCasStatements } from "./attempt-settlement-cas";
import { buildAttemptSettlementEffectStatements } from "./attempt-settlement-effects";
import {
	applySettlementRunnerMetrics,
	buildWorkAttemptSettlementMetadata,
} from "./attempt-settlement-metadata";
import {
	projectSettlementState,
	type SettleWorkItemAttemptParams,
	validateSettlementOutcome,
	validateSettlementTaskResult,
} from "./attempt-settlement-state";
import {
	buildCloudPushHandoffStatement,
	hasRefusedCloudPush,
} from "./cloud-push-handoff";
import { childReportStatements } from "./child-delegation-report";
import { retireDecisionReviews } from "./decision-review-retirement";
import { getScopedWorkItem, WorkFactoryError } from "./factory-state";
import { buildHandInStatements } from "./hand-in-statements";
import { hasPersonStop, unacknowledgedOwnerUpdates } from "./owner-updates";
import { isPausedWorkAttempt } from "./attempt-pause-transition";
import {
	assertTediCommit,
	buildPublishReviewStatements,
	openPublishedCheck,
	publishedChangeReview,
	recordPublishedWithoutReview,
} from "./publish-review";
import { reviewStepIsOpen } from "./published-without-review";
import { completeWorkWaitingOnUnrequiredChecks } from "./production-verification-closeout";
import { chooseHandInReview } from "./review-level";
import { buildWorkRunBlockStatements } from "./run-block-statements";
import { buildWorkCostAlertComment } from "./work-cost-alerts";
import {
	assertWorkReviewPolicyChange,
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "./work-review-policy";

/** Same-Attempt heartbeats racing a settle; each retry re-checks every fence. */
const SETTLE_VERSION_RETRIES = 3;

export async function settleWorkItemAttempt(
	db: DbQueryClient,
	params: SettleWorkItemAttemptParams,
): Promise<{
	workItem: WorkItem;
	attempt: WorkAttempt;
}> {
	const settledAt = params.settledAt ?? new Date().toISOString();
	noteWorkItemChange(params.orgId, params.workItemId);
	params = await validateSettlementOutcome(db, params);
	const { failureReason, summary, runtimeState } =
		projectSettlementState(params);
	// A heartbeat from this same Attempt bumps its version without changing who
	// owns it. If one lands between the read and the write, re-check ownership
	// and retry instead of refusing a valid settle; anything that really changed
	// the fences (another executor or session, an ended state, an expired lease)
	// still fails in getAuthoritativeWorkItemAttempt.
	for (let tries = 0; ; tries++) {
		const prior = await getAuthoritativeWorkItemAttempt(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			attemptId: params.attemptId,
			executor: params.executor,
			sessionId: params.sessionId,
			externalSessionKey: params.externalSessionKey,
			at: settledAt,
		});
		await validateSettlementTaskResult(db, params, prior);
		const settlementMetadata = buildWorkAttemptSettlementMetadata({
			priorMetadata: prior.metadata,
			metadata: failureReason
				? { ...params.metadata, failureReason }
				: params.metadata,
			repositoryLifecycle: params.repositoryLifecycle,
			attemptId: params.attemptId,
			workItemId: params.workItemId,
		});
		const { resolvedCostMicros, actualCostMicros } =
			await applySettlementRunnerMetrics(
				db,
				params,
				prior,
				settledAt,
				settlementMetadata,
			);
		const currentWork = await getScopedWorkItem(
			db,
			params.orgId,
			params.workItemId,
		);
		const result = settlementMetadata.laneResult;
		const dispatchVersion = prior.metadata.dispatchVersion;
		const earlierRevision =
			prior.metadata.lane === true &&
			typeof dispatchVersion === "number" &&
			dispatchVersion < currentWork.version;
		const completion =
			earlierRevision &&
			params.completion &&
			params.completion.expectedWorkItemVersion < currentWork.version
				? undefined
				: params.completion;
		// Runner briefs and results state the outcome as doneLooksLike, or the
		// title when the contract has none; a title-only contract must match.
		const outcomeText =
			currentWork.acceptanceContract?.doneLooksLike ?? currentWork.title;
		const resultMatchesOutcome =
			!!result &&
			typeof result === "object" &&
			!Array.isArray(result) &&
			result.workItemId === currentWork.id &&
			result.workVersion === dispatchVersion &&
			result.contractVersion === currentWork.acceptanceContract?.version &&
			sameOutcome(result.outcomeText, outcomeText);
		const resultMatches =
			resultMatchesOutcome &&
			(result.outcome === "completed" ||
				result.outcome === "already_satisfied");
		// Record the Attempt against its dispatch revision. A result can hand in
		// the edited Work only when the admitted outcome still applies: this
		// session made every edit itself, or no edit changed what done means.
		const earlierResultApplies =
			earlierRevision &&
			resultMatchesOutcome &&
			(result.outcome === "completed" ||
				result.outcome === "landed_unverified") &&
			(await getWorkAttemptRepositoryAdmission(db, prior))?.workItemVersion ===
				dispatchVersion &&
			((await attemptSessionEditedWork(
				db,
				prior,
				dispatchVersion,
				currentWork.version,
			)) ||
				(await workEditsPreservedOutcome(
					db,
					prior,
					dispatchVersion,
					currentWork.version,
				)));
		const recordsEarlierResultOnly = earlierRevision && !earlierResultApplies;
		if (earlierRevision) settlementMetadata.dispatchVersion = dispatchVersion;
		if (recordsEarlierResultOnly)
			settlementMetadata.supersededByWorkVersion = currentWork.version;
		settlementMetadata.workLabels = {
			complexity: currentWork.metadata?.complexity ?? null,
			risk: currentWork.metadata?.routingRisk ?? null,
			reason: currentWork.metadata?.labelReason ?? null,
			priority: currentWork.priority,
		};
		// A run a person stopped while it was paused never runs again, so nothing
		// can acknowledge its owner updates. They stay unacknowledged.
		const stoppedWhilePaused =
			params.outcome === "cancelled" &&
			isPausedWorkAttempt(prior) &&
			(await hasPersonStop(db, prior));
		const requiresOwnerAcknowledgment =
			!stoppedWhilePaused &&
			params.executor.type !== "human" &&
			["succeeded", "landed_unverified", "cancelled"].includes(params.outcome);
		const pendingOwnerUpdate =
			requiresOwnerAcknowledgment && currentWork.metadata?.ownerUpdateRevision
				? unacknowledgedOwnerUpdates(db, params)
				: undefined;
		if (pendingOwnerUpdate) {
			const [pending] = await db
				.select({ id: workItems.id })
				.from(workItems)
				.where(
					and(
						eq(workItems.id, params.workItemId),
						eq(workItems.orgId, params.orgId),
						pendingOwnerUpdate,
					),
				)
				.limit(1);
			if (pending)
				throw new WorkFactoryError(
					"NOT_READY",
					"Read the current Work context and explicitly acknowledge its owner-update Interactions before closeout. Delivery is not acknowledgment; continued execution needs separate evidence.",
				);
		}
		if (params.reviewPolicy) {
			if (
				params.outcome !== "succeeded" &&
				params.outcome !== "landed_unverified"
			)
				throw new WorkFactoryError(
					"NOT_READY",
					"Review policy can be raised with a successful hand-in",
				);
			assertWorkReviewPolicyChange(currentWork, params.reviewPolicy, {
				type: prior.executorType === "human" ? "user" : prior.executorType,
			});
		}
		// A commit that is only saved on the Work Item has delivered nothing yet.
		const unpublished =
			prior.executorType === "tedi" &&
			params.tediCommit?.state !== "published" &&
			(params.outcome === "succeeded" ||
				params.outcome === "landed_unverified") &&
			(await hasRefusedCloudPush(db, prior));
		const answerForEarlierTaskText =
			(params.outcome === "succeeded" ||
				params.outcome === "landed_unverified") &&
			currentWork.disposition === "accepted" &&
			(await tediTaskTextChanged(db, prior, currentWork));
		if (answerForEarlierTaskText)
			settlementMetadata.answerForEarlierTaskText = true;
		const withholdsHandIn =
			recordsEarlierResultOnly || unpublished || answerForEarlierTaskText;
		const handsIn =
			!withholdsHandIn &&
			(params.outcome === "succeeded" ||
				params.outcome === "landed_unverified") &&
			!currentWork.handedInAt &&
			!currentWork.reviewOfWorkItemId &&
			currentWork.metadata?.reviewStep !== "check" &&
			currentWork.disposition === "accepted";
		const checks = await getRunnerChecks(db, params.orgId);
		const { tediCommit } = params;
		const tedi = tediCommit
			? await assertTediCommit(db, {
					commit: tediCommit,
					outcome: params.outcome,
					attempt: prior,
					cloudPublished: params.cloudPublished,
				})
			: undefined;
		const publishes =
			tedi && tediCommit?.state === "published"
				? { commits: tediCommit.commits, tedi }
				: undefined;
		// A Fix step's commits belong to the Work it repairs.
		const original =
			currentWork.reviewOfWorkItemId &&
			(publishes ||
				(currentWork.metadata?.reviewStep === "fix" &&
					(params.outcome === "succeeded" ||
						params.outcome === "landed_unverified")))
				? await getScopedWorkItem(
						db,
						params.orgId,
						currentWork.reviewOfWorkItemId,
					)
				: currentWork;
		const fix = original === currentWork ? undefined : currentWork;
		const publication = await publishedChangeReview(db, {
			original,
			fix,
			published: publishes,
			metadata: settlementMetadata,
			at: settledAt,
		});
		if (tediCommit) settlementMetadata.tediCommit = tediCommit;
		const settledItem =
			publishes && original === currentWork
				? {
						...currentWork,
						metadata: {
							...currentWork.metadata,
							publishedWithoutReview: publication.marker!,
						},
					}
				: currentWork;
		const review = handsIn
			? await chooseHandInReview(db, {
					item: settledItem,
					checks,
					attempt: prior,
					outcome: params.outcome,
					requested: params.reviewPolicy,
					laneResult: settlementMetadata.laneResult,
					publishedUnchecked: publication.needsCheck,
				})
			: undefined;
		const handInCheck = publication.handInCheck(
			review?.policy === "check" && !review.publishedOnly,
		);
		const handInItem = {
			...settledItem,
			reviewPolicy:
				review?.policy ?? params.reviewPolicy ?? currentWork.reviewPolicy,
		};
		const ownerCompletionAuthorized = completion?.actor.type === "user";
		const closesWork =
			completion &&
			!withholdsHandIn &&
			(ownerCompletionAuthorized ||
				!ownerOnlyCompletionProblem(currentWork, checks)) &&
			workReviewPolicy(handInItem) === "none";
		const settleEventId = crypto.randomUUID();
		const winner = sql`EXISTS (SELECT 1 FROM ${workEvents} winner WHERE winner.id = ${settleEventId})`;
		const {
			statements: handIn,
			passParent,
			checkId,
			fence,
		} = withholdsHandIn
			? { statements: [] }
			: await buildHandInStatements(db, {
					item: handInItem,
					// The check brief and result version read what this settlement reports.
					attempt: { ...prior, metadata: settlementMetadata },
					outcome: params.outcome,
					at: settledAt,
					summary: params.summary ?? summary,
					review,
					checks,
					ownerCompletionAuthorized,
					laneResult: settlementMetadata.laneResult,
					winner,
					handInCheck,
				});
		// The commits are on main now, so their Check does not wait for a run
		// that hands the Work in: there may never be one. A Fix that its open
		// original does not wait for yet gets the Check of its answer here too.
		const answersFault =
			fix &&
			!unpublished &&
			!checkId &&
			!handInCheck.passedById &&
			(params.outcome === "succeeded" ||
				params.outcome === "landed_unverified") &&
			original.disposition === "accepted" &&
			original.reviewWorkItemId !== fix.id;
		const publishedCheckId =
			publication.marker &&
			!checkId &&
			(publication.owed.length || answersFault)
				? crypto.randomUUID()
				: undefined;
		const published: BatchItem<"sqlite">[] = [];
		if (publishedCheckId && publication.marker)
			published.push(
				openPublishedCheck(db, {
					id: publishedCheckId,
					original,
					source: currentWork,
					marker: publication.marker,
					commits: answersFault ? handInCheck.commits : publication.owed,
					attempt: { ...prior, metadata: settlementMetadata },
					outcome: params.outcome,
					checks,
					at: settledAt,
					winner,
				}),
			);
		if (publishes && publication.marker)
			published.push(
				recordPublishedWithoutReview(db, {
					orgId: params.orgId,
					workItemId: original.id,
					marker: publication.marker,
					winner,
				}),
			);
		// A Check that closes first cannot take this hand-in.
		const reviewFence =
			checkId && checkId === handInCheck.openStepId
				? reviewStepIsOpen(params.orgId, checkId)
				: fence;
		const declaresBlock =
			!recordsEarlierResultOnly &&
			result &&
			typeof result === "object" &&
			!Array.isArray(result) &&
			result.outcome === "blocked";
		if (declaresBlock) {
			const admission = await getWorkAttemptRepositoryAdmission(db, prior);
			if (
				params.outcome !== "cancelled" ||
				prior.metadata.lane !== true ||
				admission?.workItemVersion !== currentWork.version ||
				admission.admissionSpecRevision !== currentWork.admissionSpecRevision ||
				result.workItemId !== currentWork.id ||
				result.workVersion !== currentWork.version ||
				result.contractVersion !== currentWork.acceptanceContract?.version ||
				!sameOutcome(result.outcomeText, outcomeText)
			)
				throw new WorkFactoryError(
					"NOT_READY",
					"Run blocker does not match the admitted Work contract",
				);
		}
		const activeBlock = currentWork.metadata?.runBlock;
		const failedApproval =
			(params.outcome === "failed" || params.outcome === "rejected") &&
			activeBlock &&
			typeof activeBlock === "object" &&
			!Array.isArray(activeBlock) &&
			activeBlock.kind === "approval" &&
			activeBlock.approvalSource !== "machine" &&
			activeBlock.version === currentWork.version &&
			typeof activeBlock.startedAt === "string" &&
			activeBlock.startedAt < prior.startedAt
				? { kind: "approval", proposalId: activeBlock.proposalId }
				: undefined;
		let block: WorkRunBlock | undefined;
		if (
			(declaresBlock || failedApproval) &&
			tediCommit?.state !== "needs_review"
		) {
			const parsed = WorkRunBlockSchema.safeParse(
				declaresBlock ? result.blocked : failedApproval,
			);
			if (!parsed.success)
				throw new WorkFactoryError("NOT_READY", "Invalid typed run blocker");
			block = parsed.data;
			if (declaresBlock && block.kind === "capability")
				settlementMetadata.laneResult = { ...result, blocked: block };
		}
		const runBlock =
			tedi && tediCommit?.state === "needs_review"
				? await buildPublishReviewStatements(db, {
						item: currentWork,
						attempt: prior,
						commit: tediCommit,
						tedi,
						checks,
						at: settledAt,
						winner,
					})
				: block
					? await buildWorkRunBlockStatements(db, {
							item: currentWork,
							attempt: prior,
							block,
							settledAt,
							winner,
						})
					: [];
		const cloudHandoff = params.cloudPushHandoff;
		const queuedHandoff =
			cloudHandoff &&
			params.outcome === "cancelled" &&
			prior.executorType === "tedi" &&
			cloudHandoff.attemptId === prior.id
				? buildCloudPushHandoffStatement(
						db,
						currentWork,
						prior,
						cloudHandoff,
						winner,
						settledAt,
					)
				: undefined;
		if (queuedHandoff && cloudHandoff)
			settlementMetadata.cloudPushHandoff = cloudHandoff;
		const { settleMutation, settleEvent } = buildAttemptSettlementCasStatements(
			db,
			{ ...params, completion },
			{
				prior,
				currentWork,
				metadata: settlementMetadata,
				resultMatches,
				pendingOwnerUpdate,
				fenceWorkRevision:
					handIn.length > 0 || runBlock.length > 0 || Boolean(queuedHandoff),
				passParent,
				reviewFence: queuedHandoff
					? and(reviewFence, queuedHandoff.fence)
					: reviewFence,
				closedWorkVersion: closesWork
					? completion.expectedWorkItemVersion
					: undefined,
				runtimeState,
				summary,
				settledAt,
				settleEventId,
			},
		);
		const { releaseResources, consumeBudgets, refuseLateFollowUps, recovered } =
			buildAttemptSettlementEffectStatements(db, params, {
				prior,
				winner,
				settledAt,
				resolvedCostMicros,
				actualCostMicros,
			});
		const childReports = childReportStatements(db, {
			orgId: params.orgId,
			workItemId: params.workItemId,
			attemptId: params.attemptId,
			settledVersion: prior.version + 1,
			winner,
			outcome: params.outcome,
			summary,
			now: settledAt,
		});
		const results = await db.batch([
			// The receipt and all conditional effects follow the winning CAS.
			settleMutation,
			settleEvent,
			...(queuedHandoff?.statements ?? []),
			// Ahead of any step this settlement opens.
			...(handIn.length || published.length
				? reviewProjectStatements(db, original, settledAt)
				: []),
			...runBlock,
			...handIn,
			// Last write to the Work: the hand-in above replaces its metadata.
			...published,
			...recovered,
			releaseResources,
			consumeBudgets,
			...(actualCostMicros !== null && actualCostMicros > 0
				? [
						buildWorkCostAlertComment(db, {
							orgId: params.orgId,
							workItemId: params.workItemId,
							attemptId: params.attemptId,
							settleEventId,
							actualCostMicros,
							settledAt,
						}),
					]
				: []),
			...childReports,
			refuseLateFollowUps,
			// The outcome row reads the attempt and budget state settled above.
			buildAttemptOutcomeInsert(db, {
				attemptId: params.attemptId,
				orgId: params.orgId,
				workItemId: params.workItemId,
				version: prior.version + 1,
				runtimeState,
				outcome: params.outcome,
				finishedAt: settledAt,
				costMicros:
					actualCostMicros ??
					(prior.metadata.expectedCostSource === undefined
						? resolvedCostMicros
						: null),
			}),
		]);
		const settledRows = results[0] as Awaited<typeof settleMutation>;
		const childReportMessages = results.at(-3) as
			| Awaited<(typeof childReports)[1]>
			| undefined;
		const report = childReportMessages?.[0];
		if (report)
			announceCommittedWorkItemChange(params.orgId, report.workItemId);
		const attempt = settledRows[0];
		if (attempt) {
			const workItem = await getScopedWorkItem(
				db,
				params.orgId,
				params.workItemId,
			);
			if (publishedCheckId)
				announceCommittedWorkItemChange(params.orgId, publishedCheckId);
			if (workItem.reviewOfWorkItemId)
				announceCommittedWorkItemChange(
					params.orgId,
					workItem.reviewOfWorkItemId,
				);
			if (workItem.reviewWorkItemId)
				announceCommittedWorkItemChange(
					params.orgId,
					workItem.reviewWorkItemId,
				);
			if (workItem.disposition === "completed")
				await retireDecisionReviews(db, {
					orgId: params.orgId,
					workItemId: params.workItemId,
					now: settledAt,
				});
			// A landed Fix of low or medium risk Work completes the original
			// instead of waiting for another Check that policy no longer asks for.
			if (
				workItem.disposition === "completed" &&
				workItem.metadata?.reviewStep === "fix" &&
				workItem.reviewOfWorkItemId
			)
				await completeWorkWaitingOnUnrequiredChecks(db, {
					orgId: params.orgId,
					now: settledAt,
					workItemId: workItem.reviewOfWorkItemId,
				}).catch((error: unknown) =>
					console.warn("[production-verification] fix closeout failed", {
						workItemId: workItem.reviewOfWorkItemId,
						error: error instanceof Error ? error.message : String(error),
					}),
				);

			return { workItem, attempt };
		}
		if (completion) {
			const current = await getScopedWorkItem(
				db,
				params.orgId,
				params.workItemId,
			);
			// A Work edit can win between the read and the batch. Rebuild the
			// settlement against that revision without the stale closeout.
			if (
				prior.metadata.lane === true &&
				typeof dispatchVersion === "number" &&
				current.version > currentWork.version &&
				tries < SETTLE_VERSION_RETRIES
			)
				continue;
			if (
				current.version !== completion.expectedWorkItemVersion ||
				current.disposition !== "accepted"
			)
				throw new WorkFactoryError(
					"NOT_READY",
					"Work changed before closeout. Read its current revision before retrying.",
				);
		}
		if (tries >= SETTLE_VERSION_RETRIES) {
			if (completion) {
				const admission = await getWorkAttemptRepositoryAdmission(db, prior);
				if (
					!admission ||
					admission.workItemVersion !== completion.expectedWorkItemVersion
				)
					throw new WorkFactoryError(
						"NOT_READY",
						"Closeout requires admission for the current Work revision.",
					);
			}
			throw new WorkFactoryError(
				"STALE_ATTEMPT",
				`Attempt ${params.attemptId} is no longer authoritative`,
			);
		}
	}
}
