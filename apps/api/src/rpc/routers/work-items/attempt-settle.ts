import { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { publicWorkText } from "@tedix/api-contract/utils/work-billing-notes";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { findRecordedSettlement } from "@tedix/db/queries/work-items/attempt-settlement-replay";
import {
	getScopedWorkItem,
	WorkFactoryError,
} from "@tedix/db/queries/work-items/factory-state";
import { toJsonRecord } from "@tedix/db/utils/json";
import {
	logAttemptMetadataShape,
	safeExceptionTopology,
} from "../../../lib/safe-log-metadata";
import { themeCommitProblem } from "../../../services/cms-theme-commit";
import { skillRevisionProblem } from "../../../services/skill-revision-proof";
import { createError, ErrorCodes } from "../../orpc";
import { stampExternalAgentMetadata } from "../work-items-principal";
import { assertWorkItemAccess } from "./access-guards";
import { ownAttemptCompletionProblem } from "./attempt-completion-policy";
import { resolveAttemptIdentity } from "./attempt-start";
import { hasRecoveredCommitCustody } from "./recovered-commit-custody";
import { workItemStewardActor } from "./steward-policy";
import { factoryOs } from "./work-authorization";
import { recordWorkCompletedLearning } from "./work-item-complete";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import type { WorkActor } from "./work-item-evidence";

export const settleAttemptProcedure = factoryOs.settleAttempt.handler(
	async ({ input, context }) => {
		logAttemptMetadataShape("settleAttempt", input.metadata);
		const workItem = await assertWorkItemAccess(context, input.id);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
		const recordedSettlement = async () => {
			const attempt = await findRecordedSettlement(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				outcome: input.outcome,
			});
			return (
				attempt && {
					workItem: await getScopedWorkItem(
						context.db,
						workItem.orgId,
						workItem.id,
					),
					attempt,
					settlement: input.settlement,
				}
			);
		};
		try {
			const { complete, settlement } = input;
			if (input.metadata && "runQuestion" in input.metadata)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Create a canonical Work Interaction before returning waiting_on_user",
				);
			if (input.metadata && "settlement" in input.metadata)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Put result proof in the typed settlement field.",
				);
			if (complete && input.outcome !== "succeeded")
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Closeout requires outcome succeeded.",
				);
			if (complete && workItem.disposition === "completed") {
				const prior = await getRecordedWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: input.attemptId,
				});
				if (
					prior?.outcome === "succeeded" &&
					prior.executorType === executor.type &&
					prior.executorId === executor.id &&
					prior.executorSessionId === (external?.executor.sessionId ?? null) &&
					prior.externalSessionKey === (external?.externalSessionKey ?? null) &&
					prior.metadata.closedWorkVersion ===
						complete.expectedWorkItemVersion &&
					workItem.version === complete.expectedWorkItemVersion + 1 &&
					prior.finishedAt === workItem.completedAt
				)
					return {
						workItem,
						attempt: prior,
						settlement: WorkAttemptSettlementSchema.safeParse(
							prior.metadata.settlement,
						).data,
					};
			}
			// An exact retry gets the recorded result before any check that needs
			// the Attempt to still be active.
			const recorded = await recordedSettlement();
			if (recorded) return recorded;
			const attempt = await getAuthoritativeWorkItemAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
			});
			const receiptMetadata = {
				...input.metadata,
				...(settlement ? { settlement } : {}),
			};
			const mergedMetadata = {
				...attempt.metadata,
				...toJsonRecord(receiptMetadata),
			};
			if (
				input.outcome === "succeeded" &&
				!(await hasRecoveredCommitCustody(context, attempt, mergedMetadata))
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Recovered commits require custody from an admitted Attempt of this Work and its recorded session",
				);
			}
			if (
				input.outcome === "succeeded" &&
				settlement?.mode === "cms_theme_commit"
			) {
				const problem = await themeCommitProblem(
					context,
					workItem,
					attempt.id,
					settlement,
				);
				if (problem) throw new WorkFactoryError("NOT_READY", problem);
			}
			// Checked here and not only at closeout: a runner whose closeout is
			// refused settles the same outcome again without completing Work.
			if (
				input.outcome === "succeeded" &&
				settlement?.mode === "skill_revision"
			) {
				const problem = await skillRevisionProblem(
					context,
					workItem,
					attempt.id,
					settlement,
				);
				if (problem) throw new WorkFactoryError("NOT_READY", problem);
			}
			let completion:
				| { actor: WorkActor; expectedWorkItemVersion: number }
				| undefined;
			const dispatchVersion = attempt.metadata.dispatchVersion;
			const closesEarlierRevision =
				complete &&
				external &&
				attempt.metadata.lane === true &&
				typeof dispatchVersion === "number" &&
				dispatchVersion <= complete.expectedWorkItemVersion &&
				complete.expectedWorkItemVersion < workItem.version;
			if (complete && !closesEarlierRevision) {
				if (
					workItem.disposition !== "accepted" ||
					workItem.version !== complete.expectedWorkItemVersion
				)
					throw createError(
						ErrorCodes.CONFLICT,
						"Work changed before closeout. Read its current revision before retrying.",
					);
				if (external) {
					const problem = await ownAttemptCompletionProblem(context, workItem, {
						...attempt,
						metadata: mergedMetadata,
					});
					if (problem) throw createError(ErrorCodes.FORBIDDEN, problem);
					completion = {
						actor: {
							type: "external_agent",
							id: executor.id,
							sessionId: external.executor.sessionId,
						},
						expectedWorkItemVersion: complete.expectedWorkItemVersion,
					};
				} else {
					completion = {
						actor: await workItemStewardActor(context, workItem, "completion"),
						expectedWorkItemVersion: complete.expectedWorkItemVersion,
					};
				}
			}
			const { summarizeFeedOutcome } =
				await import("../../../services/feed-outcome-summary");
			const summary =
				input.summary === undefined ? undefined : publicWorkText(input.summary);
			const feedSentence = await summarizeFeedOutcome(context, {
				organizationId: workItem.orgId,
				title: workItem.title,
				outcome: input.outcome,
				summary,
			});
			const { attemptRunnerMetrics } =
				await import("../../../services/attempt-runner-metrics");
			const runnerMetrics = await attemptRunnerMetrics(
				context,
				external,
				mergedMetadata,
				workItem.orgId,
			);
			const metadata = {
				...receiptMetadata,
				feedSentence,
				runnerMetrics,
			};
			const estimatedUsd = runnerMetrics.estimatedCostUsd;
			const runnerCostMicros = mergedMetadata.runnerCostMicros;
			const resolvedCostMicros =
				input.costMicros ??
				(typeof estimatedUsd === "number" &&
				Number.isFinite(estimatedUsd) &&
				estimatedUsd >= 0
					? Math.round(estimatedUsd * 1_000_000)
					: typeof runnerCostMicros === "number" &&
						  Number.isFinite(runnerCostMicros) &&
						  runnerCostMicros >= 0
						? Math.round(runnerCostMicros)
						: undefined);
			if (
				input.outcome === "succeeded" &&
				workItem.metadata?.liveReviewReceipt
			) {
				const { recordRevisionServedAtHandIn } =
					await import("../../../services/live-review-revision");
				// Without this proof the hand-in waits for the next release report.
				await recordRevisionServedAtHandIn(
					context,
					workItem,
					attempt.startedAt,
					mergedMetadata.laneResult,
				).catch((error: unknown) =>
					console.warn("live review revision read failed", {
						workItemId: workItem.id,
						exception: safeExceptionTopology(error),
					}),
				);
			}
			const settledAt = new Date().toISOString();
			const attemptSettlement = {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				outcome: input.outcome,
				reviewPolicy: input.reviewPolicy,
				summary,
				metadata: external
					? toJsonRecord(stampExternalAgentMetadata(external, metadata))
					: toJsonRecord(metadata),
				repositoryLifecycle: input.repositoryLifecycle,
				completion,
				costMicros: resolvedCostMicros,
				tediCommit: input.tediCommit,
				settledAt,
			};
			const settled = await settleWorkItemAttempt(
				context.db,
				attemptSettlement,
			);
			if (
				isRecord(mergedMetadata.routing) &&
				typeof mergedMetadata.routing.modelProvider === "string" &&
				mergedMetadata.routing.modelProvider.startsWith("key/")
			) {
				const { recordOwnKeyAttemptUsage } =
					await import("../../../services/own-key-attempt-usage");
				// The settle is recorded; a ledger write failure must not undo it.
				await recordOwnKeyAttemptUsage(context, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: input.attemptId,
					metadata: mergedMetadata,
					runnerMetrics,
					settledAt,
				}).catch((error: unknown) =>
					console.warn("own-key Attempt ledger row failed", {
						workItemId: workItem.id,
						exception: safeExceptionTopology(error),
					}),
				);
			}
			const block = settled.workItem.metadata?.runBlock;
			if (
				context.waitUntil &&
				isRecord(block) &&
				block.kind === "person" &&
				block.version === settled.workItem.version &&
				block.settledAt === settledAt &&
				(block.interactionId === null || block.helpDelivery === "pending")
			) {
				context.waitUntil(
					import("../agent-turn-attention")
						.then(({ triageHeldWorkQuestions }) =>
							triageHeldWorkQuestions(context, {
								orgId: workItem.orgId,
								at: settledAt,
								deadlineMs: Date.now() + 10_000,
								workItemId: workItem.id,
							}),
						)
						.catch((error: unknown) =>
							console.warn("held Work question triage failed", {
								workItemId: workItem.id,
								exception: safeExceptionTopology(error),
							}),
						),
				);
			}
			const { notifyAgentRunEnded } =
				await import("../../../services/agent-run-ended-notice");
			// The settle is recorded; reporting it to the chat must not delay or
			// fail the runner's response.
			const notice = notifyAgentRunEnded(
				context,
				settled.workItem,
				settled.attempt,
			);
			if (context.waitUntil) context.waitUntil(notice);
			else await notice;
			const { recordAgentRunOutcomeLesson } =
				await import("../../../services/agent-run-outcome-lesson");
			// The tedi that started the run remembers how it ended.
			const lesson = recordAgentRunOutcomeLesson(
				context,
				settled.workItem,
				settled.attempt,
			);
			if (context.waitUntil) context.waitUntil(lesson);
			else await lesson;
			if (settled.workItem.disposition === "completed")
				await recordWorkCompletedLearning(context, settled.workItem);
			return { ...settled, settlement };
		} catch (error) {
			// A parallel retry may have settled this Attempt after the first check.
			if (error instanceof WorkFactoryError && error.code === "STALE_ATTEMPT") {
				const recorded = await recordedSettlement().catch(() => null);
				if (recorded) return recorded;
			}
			rethrowWorkItemWriteError(error);
		}
	},
);
