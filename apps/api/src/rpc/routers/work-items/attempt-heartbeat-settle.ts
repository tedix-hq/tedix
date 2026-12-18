import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	logAttemptMetadataShape,
	safeExceptionTopology,
} from "../../../lib/safe-log-metadata";
import { hasRecoveredCommitCustody } from "./recovered-commit-custody";
import { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { heartbeatWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-heartbeat";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { createError, createErrorWithData, ErrorCodes } from "../../orpc";
import { stampExternalAgentMetadata } from "../work-items-principal";
import { assertWorkItemAccess } from "./access-guards";
import { workItemStewardActor } from "./steward-policy";
import { ownAttemptCompletionProblem } from "./attempt-completion-policy";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { factoryOs } from "./work-authorization";
import {
	organizationAttemptPilot,
	unwrapOrganizationAttempt,
} from "../../../services/organization-interactions";
import { requireOrgId } from "../../org-scope";
import type { WorkActor } from "./work-item-evidence";
import { recordWorkCompletedLearning } from "./work-item-complete";
import {
	WORK_ATTEMPT_LEASE_TTL_MS,
	resolveAttemptIdentity,
} from "./attempt-start";

export const heartbeatAttemptProcedure = factoryOs.heartbeatAttempt.handler(
	async ({ input, context }) => {
		const startedAt = Date.now();
		let authenticatedAt: number | undefined;
		let refusedAt: number | undefined;
		let workAccessStartedAt: number | undefined;
		let phase: "organization" | "shared" | undefined;
		let outcome = "success";
		try {
			const orgId = requireOrgId(context);
			const { executor, external } = await resolveAttemptIdentity(
				context,
				orgId,
			);
			authenticatedAt = Date.now();
			const heartbeat = {
				orgId,
				workItemId: input.id,
				attemptId: input.attemptId,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				heartbeatAt: new Date().toISOString(),
				leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
				costMicros: input.costMicros,
				runnerSample: input.runnerSample,
			};
			const pilot = organizationAttemptPilot(context.env, orgId);
			phase = pilot ? "organization" : "shared";
			// Both routes end in the scoped renewal. Its composite Work Item FK
			// guarantees the returned Attempt belongs to this organization's Work.
			return pilot
				? unwrapOrganizationAttempt(
						await pilot.organizationAttemptHeartbeat(heartbeat),
					)
				: await heartbeatWorkItemAttempt(context.db, heartbeat);
		} catch (error) {
			refusedAt = Date.now();
			const factoryError =
				error instanceof WorkFactoryError ? error : undefined;
			const reason = factoryError?.code;
			outcome = reason ?? "error";
			// The paused row already establishes the organization and Work scope.
			if (factoryError?.code === "ATTEMPT_PAUSED")
				throw createErrorWithData(ErrorCodes.CONFLICT, factoryError.message, {
					reason: factoryError.code,
					attemptId: input.attemptId,
					retryable: false,
				});
			// Keep the existing missing-Work and wrong-organization errors.
			workAccessStartedAt = Date.now();
			await assertWorkItemAccess(context, input.id);
			if (reason === "STALE_ATTEMPT")
				throw createErrorWithData(
					ErrorCodes.CONFLICT,
					`STALE_ATTEMPT: Attempt ${input.attemptId} is no longer current. Stop this run and do not retry the heartbeat. Check the Work Item before requesting a new Attempt.`,
					{ reason, attemptId: input.attemptId, retryable: false },
				);
			rethrowWorkItemWriteError(error);
		} finally {
			const finishedAt = Date.now();
			const handlerMs = finishedAt - startedAt;
			const renewalEndedAt = refusedAt ?? finishedAt;
			if (refusedAt !== undefined || handlerMs >= 200 || Math.random() < 0.05)
				console.info({
					event: "work_attempt_heartbeat_timing",
					phase,
					outcome,
					executorAuthMs: (authenticatedAt ?? renewalEndedAt) - startedAt,
					fencedRenewalMs: renewalEndedAt - (authenticatedAt ?? renewalEndedAt),
					workAccessMs:
						workAccessStartedAt === undefined
							? 0
							: finishedAt - workAccessStartedAt,
					handlerMs,
				});
		}
	},
);

export const settleAttemptProcedure = factoryOs.settleAttempt.handler(
	async ({ input, context }) => {
		logAttemptMetadataShape("settleAttempt", input.metadata);
		const workItem = await assertWorkItemAccess(context, input.id);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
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
			// An exact retry of a settled Attempt gets the stored receipt before
			// any check that needs the Attempt to still be active.
			const earlyPilot = organizationAttemptPilot(context.env, workItem.orgId);
			if (earlyPilot) {
				const { receipt } = unwrapOrganizationAttempt(
					await earlyPilot.organizationAttemptReplay({
						orgId: workItem.orgId,
						workItemId: workItem.id,
						attemptId: input.attemptId,
						executor,
						sessionId:
							executor.type === "external_agent"
								? executor.sessionId
								: undefined,
						externalSessionKey: external?.externalSessionKey,
						outcome: input.outcome,
					}),
				);
				if (receipt)
					return {
						workItem: receipt.workItem,
						attempt: receipt.attempt,
						settlement,
					};
			}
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
			let completion:
				| { actor: WorkActor; expectedWorkItemVersion: number }
				| undefined;
			if (complete) {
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
			const feedSentence = await summarizeFeedOutcome(context, {
				organizationId: workItem.orgId,
				title: workItem.title,
				outcome: input.outcome,
				summary: input.summary,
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
				summary: input.summary,
				metadata: external
					? toJsonRecord(stampExternalAgentMetadata(external, metadata))
					: toJsonRecord(metadata),
				repositoryLifecycle: input.repositoryLifecycle,
				completion,
				costMicros: resolvedCostMicros,
				settledAt,
			};
			const pilot = organizationAttemptPilot(context.env, workItem.orgId);
			const pilotSettled = pilot
				? unwrapOrganizationAttempt(
						await pilot.organizationAttemptSettle(attemptSettlement),
					)
				: undefined;
			// An exact retry gets the stored receipt; nothing else runs again.
			if (pilotSettled?.replayed)
				return {
					workItem: pilotSettled.workItem,
					attempt: pilotSettled.attempt,
					settlement,
				};
			const settled =
				pilotSettled ??
				(await settleWorkItemAttempt(context.db, attemptSettlement));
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
				block.interactionId === null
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
			rethrowWorkItemWriteError(error);
		}
	},
);
