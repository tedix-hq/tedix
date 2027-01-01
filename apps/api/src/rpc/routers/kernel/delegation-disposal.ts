import {
	CloudPushHandoffSchema,
	runnerHandoffStep,
} from "@tedix/api-contract/utils/cloud-push";
import {
	hasRefusedCloudPush,
	readSavedCloudPush,
} from "@tedix/db/queries/work-items/cloud-push-handoff";
import { readOrgDispatchPolicyLayer } from "./tedi-delegation-policy";
import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { readCreditStop } from "@tedix/api-contract/schemas/runtime-entitlements";
import type { TediRunStatus } from "@tedix/api-contract/schemas/cognitive-runtime-enums";
import type { PendingWorkReview } from "@tedix/api-contract/schemas/work-item-verification";
import { DelegationFyiSchema } from "@tedix/api-contract/schemas/work-activity";
import {
	recordDelegationFyi,
	readDelegationFyi,
} from "@tedix/db/queries/work-items/delegation-autonomy";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { tediTaskTextChanged } from "@tedix/db/queries/work-items/attempt-authority";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { handInExpiredAttempt } from "@tedix/db/queries/work-items/expired-attempt-hand-in";
import { addWorkItemCommentIfAbsent } from "@tedix/db/queries/work-items/comments";
import { cancelWorkItem } from "@tedix/db/queries/work-items/work-item-cancel";
import { completeWorkItem } from "@tedix/db/queries/work-items/work-item-complete";
import { getWorkItemById } from "@tedix/db/queries/work-items/work-item-reads";
import { getRunnerChecks } from "@tedix/db/queries/runner-policy";
import {
	ownerOnlyCompletionProblem,
	workReviewPolicy,
} from "@tedix/db/queries/work-items/work-review-policy";
import type { WorkItem } from "@tedix/db/schema/work-items";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import type { BaseContext } from "../../orpc";
import type { DelegatedStopClassification } from "./delegated-stop";
import type { DeclaredDelegationOutcome } from "./delegation-outcome";
import { HOME_DELEGATION_REVIEW_SOURCE } from "./delegation-approver";
import { wakeRunnerForHandedOverWork } from "./delegation-runner-wake";
import { startCloudPublish } from "./delegation-cloud-publish";
import {
	classifyTerminalDelegation,
	delegatedAnswer,
	type DelegationAttemptResult,
} from "./delegation-disposition";
import {
	errorMessage,
	nonNullRecord,
	numberFromPayload,
} from "./runtime-shared";
import {
	delegationFeedSentence,
	delegationProofTranscriptPreview,
	type DelegationProofRefs,
	type DelegationRequiredProofKind,
	type DelegationSteeringProofRefs,
} from "./delegation-proof";
import { optionalString } from "@tedix/worker-kit/text";

/**
 * Deterministic id for a delegation's terminal disposition comment.
 *
 * The id must be stable for one ATTEMPT (so a racing second reconcile of the
 * same attempt writes no duplicate row) yet distinct ACROSS attempts. Keying it
 * on status alone made a genuine second failure indistinguishable from a
 * duplicate write, so `onConflictDoNothing` silently dropped it while the
 * attempt failure reason and retry count changed underneath.
 *
 * Attempt 0 keeps the historical id so existing rows still match.
 */
export function delegationTerminalCommentId(
	workItemId: string,
	childRunStatus: string,
	retryCount = 0,
): string {
	const base = `${workItemId}:terminal:${childRunStatus}`;
	return retryCount > 0 ? `${base}:${retryCount}` : base;
}

/** The review that handed-in Work waits for; null when nothing holds it open. */
function pendingReviewOf(item: WorkItem | null): PendingWorkReview | null {
	if (item?.disposition !== "accepted" || !item.handedInAt) return null;
	return {
		kind: workReviewPolicy(item) === "approval" ? "approval" : "check",
		workItemId: item.id,
	};
}

/** Settle the exact tedi Attempt from the task/runtime outcome, then complete Home wrappers.
 * Result references remain telemetry; neither proof qualification nor evidence persistence is a prerequisite.
 */
export async function disposeDelegationWorkItem(
	context: BaseContext,
	input: {
		childRunId: string;
		childRunStatus: TediRunStatus;
		createdAt: string;
		delegatedTediId: string;
		delegationError: string | null;
		/** Runtime stop classification: `partial` (output before the stop) or `failed` (marker only). */
		childStop?: DelegatedStopClassification | null;
		/** Decoded only from the latest final assistant, never synthesized evidence. */
		declaredOutcome?: DeclaredDelegationOutcome | null;
		/** The child's own final message. */
		answer?: string | null;
		organizationId: string;
		proof: DelegationProofRefs;
		steeringProof?: DelegationSteeringProofRefs | null;
		workItemId: string;
	},
): Promise<DelegationAttemptResult | null> {
	let canonicalWorkItemReuse = false;
	let homeCreatedDelegationWrapper = false;
	let taskTitle = "Delegated work";
	let tediName = "The tedi";
	let requiredProofKind: DelegationRequiredProofKind = null;
	let item: Awaited<ReturnType<typeof getWorkItemById>> = null;
	try {
		const tedi = await getTediByIdForOrganization(
			context.db,
			input.delegatedTediId,
			input.organizationId,
		);
		if (tedi?.name?.trim()) tediName = tedi.name.trim();
	} catch (error) {
		console.warn("[kernelRuntime] delegated tedi name lookup failed", {
			delegatedTediId: input.delegatedTediId,
			error: errorMessage(error),
		});
	}
	try {
		const existingItem = await getWorkItemById(
			context.db,
			input.workItemId,
			input.organizationId,
		);
		item = existingItem;
		const existingMetadata = nonNullRecord(existingItem?.metadata);
		taskTitle = existingItem?.title ?? taskTitle;
		homeCreatedDelegationWrapper = Boolean(
			existingItem &&
			((existingMetadata?.source === "kernelRuntime.directDelegation" &&
				existingMetadata.childRunId === input.childRunId) ||
				existingMetadata?.source === HOME_DELEGATION_REVIEW_SOURCE),
		);
		canonicalWorkItemReuse = existingMetadata?.canonicalWorkItemReuse === true;
		requiredProofKind =
			existingMetadata?.requiredProofKind === "code" ||
			existingMetadata?.requiredProofKind === "terminal_execution"
				? existingMetadata.requiredProofKind
				: null;
	} catch (error) {
		console.warn(
			"[kernelRuntime] delegated Work Item reuse lookup failed (fail-soft)",
			{
				workItemId: input.workItemId,
				childRunId: input.childRunId,
				error: errorMessage(error),
			},
		);
	}
	const proofMetadata = {
		childRunId: input.childRunId,
		childRunStatus: input.childRunStatus,
		declaredOutcome: input.declaredOutcome ?? null,
		childStopReason: input.childStop?.stopReason ?? null,
		childStopOutcome: input.childStop?.outcome ?? null,
		childStopDetail: input.childStop?.detail ?? null,
		repoCommitSha: input.proof.repoCommitSha,
		prRef: input.proof.prRef,
		rationaleRef: input.proof.rationaleRef,
		artifactRefs: input.proof.artifactRefs,
		terminalExecutionSucceeded: input.proof.terminalExecutionSucceeded,
		hasProof: input.proof.hasProof,
		evidenceState: input.proof.evidenceState,
		requiredProofKind,
		transcriptPreview: delegationProofTranscriptPreview(input.proof.transcript),
		...(input.steeringProof
			? {
					steeringProof: {
						childRunId: input.steeringProof.childRunId,
						childRunStatus: input.steeringProof.status,
						childRunLatestEventAt: input.steeringProof.latestEventAt,
						childRunLatestEventKind: input.steeringProof.latestEventKind,
						childRunTerminalAt: input.steeringProof.terminalAt,
						hasProof: input.steeringProof.hasProof,
						transcriptPreview: delegationProofTranscriptPreview(
							input.steeringProof.transcript,
						),
					},
				}
			: {}),
		source: "kernelRuntime.directDelegation",
	};

	// A person gave this Work to the tedi, so its answer belongs on the Work.
	// A wrapper made for a chat may be private: the chat itself gets the answer.
	const answer =
		item && !homeCreatedDelegationWrapper
			? delegatedAnswer(input.answer)
			: null;
	const disposition = classifyTerminalDelegation({
		...input,
		canonicalWorkItemReuse,
		tediName,
		taskTitle,
		answer,
	});
	if (!disposition) return null;
	const { blocker } = disposition;
	let {
		outcome,
		feedOutcome,
		body,
		releaseReason,
		failureReason,
		retryable,
		recoveryHints,
	} = disposition;
	const result: DelegationAttemptResult = {
		outcome,
		workItemDisposition: disposition.workItemDisposition,
		failureReason: failureReason ?? null,
		retryable,
		hasProof: input.proof.hasProof,
		evidenceState: input.proof.evidenceState,
		recoveryHints,
		blocker,
	};
	const canonicalProofRef =
		input.proof.repoCommitSha ??
		input.proof.prRef ??
		input.proof.artifactRefs[0] ??
		input.proof.rationaleRef ??
		`child-run:${input.childRunId}`;
	let retryCount = 0;
	let attemptLeaseExpired = false;
	let autonomyClass: string | undefined;
	let homeRunId: string | undefined;
	try {
		const attempts = (
			await listWorkItemAttempts(context.db, {
				orgId: input.organizationId,
				workItemId: input.workItemId,
				limit: 100,
			})
		).data;
		const matchCloudAttempt = (candidate: (typeof attempts)[number]) =>
			candidate.runId === input.childRunId &&
			candidate.executorType === "tedi" &&
			candidate.executorId === input.delegatedTediId;
		const routed = attempts.find(
			(candidate) =>
				matchCloudAttempt(candidate) &&
				candidate.outcome === "cancelled" &&
				CloudPushHandoffSchema.safeParse(candidate.metadata.cloudPushHandoff)
					.success,
		);
		if (routed)
			return {
				...result,
				outcome: "cancelled",
				workItemDisposition: "accepted",
				failureReason: null,
				retryable: false,
				recoveryHints: [],
				blocker: null,
				handedToRunner: true,
			};
		const attempt = attempts.find(
			(candidate) =>
				candidate.runId === input.childRunId &&
				candidate.executorType === "tedi" &&
				candidate.executorId === input.delegatedTediId &&
				["running", "waiting", "retrying"].includes(candidate.runtimeState),
		);
		const settledSucceededAttempt = attempts.find(
			(candidate) =>
				candidate.runId === input.childRunId &&
				candidate.executorType === "tedi" &&
				candidate.executorId === input.delegatedTediId &&
				candidate.runtimeState === "finished" &&
				candidate.outcome === "succeeded",
		);
		// The lease sweeper retires an attempt whose 5-minute lease elapsed
		// without a heartbeat, and heartbeats are read-driven: a child that
		// finishes while nobody reads the run set reaches terminal reconcile
		// with its attempt already `expired`. That attempt is still this exact
		// child run and executor, so it remains the settlement fence. Without
		// it, a completed child could never complete its Home wrapper and a
		// failed child never recorded its failure.
		const expiredAttempt = attempts.find(
			(candidate) =>
				candidate.runId === input.childRunId &&
				candidate.executorType === "tedi" &&
				candidate.executorId === input.delegatedTediId &&
				candidate.runtimeState === "expired",
		);
		const delegationAttempt =
			attempt ?? settledSucceededAttempt ?? expiredAttempt;
		autonomyClass = optionalString(
			nonNullRecord(delegationAttempt?.metadata)?.autonomyClass,
		);
		homeRunId = optionalString(
			nonNullRecord(delegationAttempt?.metadata)?.homeRunId,
		);
		attemptLeaseExpired = Boolean(
			!attempt && !settledSucceededAttempt && expiredAttempt,
		);
		canonicalWorkItemReuse ||=
			nonNullRecord(delegationAttempt?.metadata)?.canonicalWorkItemReuse ===
			true;
		if (input.childRunStatus === "canceled" && canonicalWorkItemReuse) {
			releaseReason = "delegation_cancelled_canonical_reuse";
			failureReason = undefined;
			retryable = true;
			recoveryHints = ["redispatch_same_work_order"];
			body =
				"Delegated tedi assignment was cancelled; the canonical Work Item was returned to accepted for another claim.";
			result.workItemDisposition = "accepted";
			result.failureReason = null;
			result.retryable = true;
		}
		retryCount =
			numberFromPayload(
				nonNullRecord(delegationAttempt?.metadata)?.retryCount,
			) ?? 0;
		// Completion cannot be inferred from evidence belonging to another executor or run.
		if (outcome === "succeeded" && !delegationAttempt) {
			throw baseErrorConstructors.CONFLICT({
				message:
					"Delegation settlement requires the exact active, previously succeeded, or lease-expired attempt fence",
			});
		}

		if (attempt && item && input.childRunStatus !== "canceled") {
			const handoff = await readSavedCloudPush(context.db, item, attempt);
			const policy = handoff
				? await readOrgDispatchPolicyLayer(context.db, input.organizationId)
				: null;
			if (
				handoff &&
				policy?.effect !== "deny" &&
				policy?.platformAutonomy !== false &&
				policy?.autonomy?.maxRisk === "high" &&
				!policy.autonomy.askForClasses?.some(
					(name) =>
						name === "*" ||
						name === autonomyClass ||
						name === "delegation:cloud-push-handoff",
				)
			) {
				const handedOver: DelegationAttemptResult = {
					...result,
					outcome: "cancelled",
					workItemDisposition: "accepted",
					failureReason: null,
					retryable: false,
					recoveryHints: [],
					blocker: null,
					handedToRunner: true,
				};
				// The publisher settles this Attempt itself, and hands over to a
				// runner when it does not publish.
				if (
					await startCloudPublish(context, {
						organizationId: input.organizationId,
						tediId: input.delegatedTediId,
						workItemId: item.id,
						attemptId: attempt.id,
					})
				)
					return { ...handedOver, cloudPublishing: true };
				try {
					await settleWorkItemAttempt(context.db, {
						orgId: input.organizationId,
						workItemId: item.id,
						attemptId: attempt.id,
						executor: { type: "tedi", id: input.delegatedTediId },
						outcome: "cancelled",
						summary: "Saved commit handed over to the Mac runner queue.",
						cloudPushHandoff: handoff,
						settledAt: input.createdAt,
					});
				} catch (error) {
					const latest = await getWorkItemById(context.db, item.id, item.orgId);
					if (
						CloudPushHandoffSchema.safeParse(latest?.metadata?.cloudPushHandoff)
							.data?.attemptId !== attempt.id
					)
						throw error;
				}
				await wakeRunnerForHandedOverWork(context, {
					organizationId: input.organizationId,
					tediId: input.delegatedTediId,
					workItemId: item.id,
				});
				return handedOver;
			}
		}

		// A refused push that no runner took over is not a delivered result.
		if (
			outcome === "succeeded" &&
			delegationAttempt &&
			// The cloud publisher already put this Attempt's commit on main.
			!nonNullRecord(delegationAttempt.metadata?.tediCommit) &&
			(await hasRefusedCloudPush(context.db, delegationAttempt))
		) {
			outcome = result.outcome = "failed";
			feedOutcome = "partial";
			releaseReason = "delegation_commit_unpublished";
			failureReason = result.failureReason = "partial_result";
			retryable = result.retryable = false;
			recoveryHints = result.recoveryHints = ["reroute_to_home"];
			body = `The commit is saved on this Work Item but is not on main, so the Work stays open. ${runnerHandoffStep(input.workItemId)}`;
		}

		if (attempt) {
			const creditStop =
				outcome === "failed" && readCreditStop(input.delegationError);
			try {
				await settleWorkItemAttempt(context.db, {
					orgId: input.organizationId,
					workItemId: input.workItemId,
					attemptId: attempt.id,
					executor: { type: "tedi", id: input.delegatedTediId },
					outcome,
					// The comment stays plain. The task page and the Work map find a
					// credit stop by this marker in the run summary.
					summary: creditStop ? `${body} (${creditStop.code})` : body,
					metadata: toJsonRecord({
						...proofMetadata,
						feedSentence: delegationFeedSentence(
							feedOutcome,
							tediName,
							taskTitle,
						),
						proof: canonicalProofRef,
						showsAnswer: outcome === "succeeded" && answer !== null,
						failureReason,
						retryable,
						recoveryHints,
						retryCount,
						releaseReason,
					}),
					settledAt: input.createdAt,
				});
			} catch (error) {
				const latestAttempt = (
					await listWorkItemAttempts(context.db, {
						orgId: input.organizationId,
						workItemId: input.workItemId,
						limit: 100,
					})
				).data.find(
					(candidate) =>
						candidate.id === attempt.id &&
						candidate.executorType === "tedi" &&
						candidate.executorId === input.delegatedTediId,
				);
				const settledAsRequired =
					outcome === "succeeded"
						? latestAttempt?.runtimeState === "finished" &&
							latestAttempt.outcome === "succeeded"
						: latestAttempt?.outcome === outcome;
				if (!settledAsRequired) {
					throw error;
				}
			}
		}
		// An expired Attempt can no longer settle, which is where the review is
		// chosen. Its finished result still gets that review.
		if (outcome === "succeeded" && attemptLeaseExpired && expiredAttempt)
			await handInExpiredAttempt(context.db, {
				attempt: expiredAttempt,
				summary: body,
				at: input.createdAt,
			});
		if (outcome === "succeeded" && delegationAttempt) {
			// Settled means done unless settlement handed the Work in for a review.
			// Then the reviewer completes it. Otherwise result references remain in
			// Attempt metadata, and evidence storage does not stand between
			// settlement and completion
			// (decisions/minimal-gates-over-pre-proof.md).
			const current = await getWorkItemById(
				context.db,
				input.workItemId,
				input.organizationId,
			);
			const pendingReview = pendingReviewOf(current);
			const earlierText =
				current?.disposition === "accepted" &&
				!pendingReview &&
				(await tediTaskTextChanged(context.db, delegationAttempt, current));
			if (pendingReview) {
				result.pendingReview = pendingReview;
			} else if (earlierText) {
				result.answerForEarlierTaskText = true;
				body = `This answer is for the earlier task text. ${body}`;
			} else if (!homeCreatedDelegationWrapper) {
				// Reused Work keeps the disposition its own lifecycle gives it.
			} else if (
				current?.disposition === "accepted" &&
				(attemptLeaseExpired ||
					(current.requiredAuthorities.length > 0 &&
						ownerOnlyCompletionProblem(
							current,
							await getRunnerChecks(context.db, input.organizationId),
						)))
			) {
				// Settlement and the hand-in above complete Work that needs no
				// review, so this Work waits for its owner or for a newer run.
			} else if (current?.disposition === "accepted") {
				try {
					await completeWorkItem(context.db, {
						orgId: input.organizationId,
						workItemId: input.workItemId,
						actor: { type: "system", id: "home" },
						expectedWorkItemVersion: current.version,
						completedAt: input.createdAt,
					});
				} catch (error) {
					const latest = await getWorkItemById(context.db, input.workItemId);
					if (latest?.disposition !== "completed") throw error;
				}
				result.workItemDisposition = "completed";
			} else if (current?.disposition === "completed") {
				result.workItemDisposition = "completed";
			} else {
				throw baseErrorConstructors.CONFLICT({
					message:
						"Home delegation settled but the Work Item is not completable",
				});
			}
		}
		if (outcome === "cancelled" && !canonicalWorkItemReuse) {
			const current = await getWorkItemById(context.db, input.workItemId);
			if (current?.disposition !== "cancelled") {
				await cancelWorkItem(context.db, {
					orgId: input.organizationId,
					workItemId: input.workItemId,
					actor: { type: "tedi", id: input.delegatedTediId },
					reason: releaseReason,
					cancelledAt: input.createdAt,
				});
			}
		}
	} catch (error) {
		if (outcome === "succeeded") throw error;
		console.warn("[kernelRuntime] disposeDelegationWorkItem failed", {
			workItemId: input.workItemId,
			childRunId: input.childRunId,
			error: errorMessage(error),
		});
	}
	try {
		await addWorkItemCommentIfAbsent(context.db, {
			id: delegationTerminalCommentId(
				input.workItemId,
				input.childRunStatus,
				retryCount,
			),
			workItemId: input.workItemId,
			orgId: input.organizationId,
			authorType: "tedi",
			authorId: input.delegatedTediId,
			body,
			metadata: toJsonRecord({
				...proofMetadata,
				failureReason,
				retryable,
				recoveryHints,
				retryCount,
				attemptLeaseExpired,
				...(result.answerForEarlierTaskText
					? { answerForEarlierTaskText: true }
					: {}),
			}),
			createdAt: input.createdAt,
		});
	} catch (error) {
		if (result.answerForEarlierTaskText) throw error;
		console.warn("[kernelRuntime] delegation terminal comment failed", {
			workItemId: input.workItemId,
			childRunId: input.childRunId,
			error: errorMessage(error),
		});
	}
	// Successful Home wrappers return only after fenced settlement and canonical
	// completion have converged; failures are not inferred from missing references.
	if (autonomyClass && homeRunId) {
		const fyiEvent = await readDelegationFyi(context.db, {
			orgId: input.organizationId,
			workItemId: input.workItemId,
			childRunId: input.childRunId,
		});
		const fyi = DelegationFyiSchema.safeParse(fyiEvent?.payload.delegationFyi);
		await recordDelegationFyi(context.db, {
			orgId: input.organizationId,
			workItemId: input.workItemId,
			at: input.createdAt,
			fyi: {
				...(fyi.success
					? fyi.data
					: {
							classId: autonomyClass,
							homeRunId,
							childRunId: input.childRunId,
							tediId: input.delegatedTediId,
							tediName,
							task: taskTitle,
						}),
				outcome: input.childRunStatus,
			},
		});
	}
	return result;
}
