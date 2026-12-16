import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	logAttemptMetadataShape,
	safeExceptionTopology,
} from "../../../lib/safe-log-metadata";
import {
	canonicalSettlementMetadata,
	createCommitResolver,
	settlementCommitShas,
} from "@tedix/db/queries/git-commit-aliases";
import { estimateObservedWorkCost } from "@tedix/db/queries/work-items/work-cost-queries";
import { grantLaneAttempt } from "@tedix/db/queries/work-items/lane-attempt-grants";
import { isOrganizationOwnerLeadAgent } from "@tedix/db/queries/work-items/delegated-approvals";
import { getProjectById } from "@tedix/db/queries/projects";
import { getRunnerChecks } from "@tedix/db/queries/runner-policy";
import { ownerOnlyCompletionProblem } from "@tedix/db/queries/work-items/work-review-policy";
import { tediAttemptGrantRefusal } from "./attempt-grant-policy";
import { hasRecoveredCommitCustody } from "./recovered-commit-custody";
import {
	normalizeNativeStewardCloseoutInput,
	assertNativeStewardCloseout,
} from "./delegated-closeout";
import {
	WorkAttemptCliRouteSchema,
	WorkAttemptCheckoutRepositorySchema,
	WorkAttemptCliRowSchema,
	ListWorkAttemptCliProjectionResultSchema,
} from "@tedix/api-contract/schemas/work-cli-projections";
import { WorkAttemptSettlementSchema } from "@tedix/api-contract/schemas/work-attempts";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { heartbeatWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-heartbeat";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import {
	getRecordedWorkItemAttempt,
	listWorkItemAttemptPages,
	listWorkItemAttempts,
} from "@tedix/db/queries/work-items/attempt-reads";
import { recordWorkAttemptRepository } from "@tedix/db/queries/work-items/attempt-repository";
import {
	findCurrentWorkItemAttempt,
	PAUSED_ATTEMPT_RUNTIME_STATE,
	pauseWorkItemAttempt,
	presentedAttemptRuntimeState,
	resumeWorkItemAttempt,
	type WorkAttemptPause,
} from "@tedix/db/queries/work-items/attempt-pause";
import type { WorkAttempt } from "@tedix/db/schema/work-items";
import { toJsonRecord } from "@tedix/db/utils/json";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import { createError, createErrorWithData, ErrorCodes } from "../../orpc";
import { withAuthorization } from "../../orpc-authorization";
import { hasScope } from "@tedix/mcp-shared/auth/scopes";
import {
	assertTediAccess,
	stampExternalAgentMetadata,
	verifiedActiveWorkActor,
	verifiedExternalAgent,
	verifiedActiveUserMembership,
} from "../work-items-principal";
import {
	assertWorkItemAccess,
	authOs,
	resolveWorkItemId,
	requireOwnerAdminWorkItemAuthor,
	workItemStewardActor,
	ownAttemptCompletionProblem,
	rethrowWorkItemWriteError,
	factoryOs,
	rethrowAttemptWriteError,
	cliLedgerOs,
} from "./policy-helpers";
import type { OrganizationWorkStateRuntime } from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import { releaseWorkAdmissionHolds } from "@tedix/db/queries/work-items/resources";
import { admitWorkAttempt, startWorkItemAttempt } from "./attempt-admission";
import {
	organizationAttemptPilot,
	unwrapOrganizationAttempt,
} from "../../../services/organization-interactions";
import { requireOrgId } from "../../org-scope";
import {
	findAssignedActiveAttempt,
	isAssignedTediExecutor,
} from "./delegated-assignment";
import { provisionWorkAttemptRepository } from "../../../services/work-artifacts-repository";
import { runnerCostForecast } from "./work-item-readiness";
import type { WorkActor } from "./work-item-evidence";
import { recordWorkCompletedLearning } from "./work-item-complete";

export const WORK_ATTEMPT_LEASE_TTL_MS = 5 * 60_000;

export async function resolveAttemptIdentity(
	context: Parameters<typeof verifiedExternalAgent>[0],
	orgId: string,
) {
	const external = await verifiedExternalAgent(context, orgId);
	if (external) return { executor: external.executor, external };
	if (!context.tediId && context.authType === "user") {
		const member = await verifiedActiveUserMembership(context, orgId);
		return {
			executor: { type: "human" as const, id: member.userId },
			external: null,
		};
	}
	if (!context.tediId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Attempt execution requires a tedi identity or verified external-agent session. This call carried neither an external-agent credential nor an owner-host Agent-Session: run `tedix agent start`, then retry with TEDIX_EXTERNAL_AGENT set to its principal key",
		);
	}
	await assertTediAccess(context, context.tediId, orgId);
	return {
		executor: { type: "tedi" as const, id: context.tediId },
		external: null,
	};
}

export const startAttemptProcedure = factoryOs.startAttempt.handler(
	async ({ input, context }) => {
		logAttemptMetadataShape("startAttempt", input.metadata);
		const beganAt = Date.now();
		let phaseBeganAt = beganAt;
		const phases: Record<string, number> = {};
		const recordPhase = (phase: string) => {
			const now = Date.now();
			phases[phase] = now - phaseBeganAt;
			phaseBeganAt = now;
		};
		const workItem = await assertWorkItemAccess(context, input.id);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
		// Human Attempts existed only for hand-cut CLI releases, which now
		// publish automatically from certified main.
		if (executor.type === "human")
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Attempts need an agent or tedi executor; CLI releases publish automatically from certified main",
			);
		const startedAt = new Date().toISOString();
		if (input.metadata?.delegatedAssignedWorkItem === true) {
			// Home may already have admitted this actor without changing ownership.
			// Resume that live authority before checking permission for a new attempt.
			if (executor.type === "tedi") {
				const attempts = await listWorkItemAttempts(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					limit: 5,
				});
				const active = findAssignedActiveAttempt(
					attempts.data,
					executor.id,
					startedAt,
				);
				if (active) return { workItem, attempt: active, resumed: true };
			}
			if (
				!isAssignedTediExecutor({
					accountableOwnerType: workItem.accountableOwnerType,
					accountableOwnerId: workItem.accountableOwnerId,
					executorType: executor.type,
					executorId: executor.id,
				})
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Delegated execution is limited to Work Items assigned to this tedi",
				);
			}
		}
		recordPhase("accessAndIdentity");
		try {
			const routedForecast = external
				? runnerCostForecast(input.metadata)
				: undefined;
			const measured =
				!routedForecast && external?.modelId
					? await estimateObservedWorkCost(context.db, {
							orgId: workItem.orgId,
							workKind: workItem.workKind,
							tool: external.harness,
							model: external.modelId,
							since: new Date(
								Date.parse(startedAt) - 30 * 86_400_000,
							).toISOString(),
						})
					: null;
			const forecast =
				routedForecast ??
				(measured !== null && measured <= Number.MAX_SAFE_INTEGER / 100_000_000
					? { expectedCostUsd: measured, expectedCostSource: "measured" }
					: { expectedCostUsd: null, expectedCostSource: "none" });
			recordPhase("costForecast");
			const pilot = organizationAttemptPilot(context.env, workItem.orgId);
			// The pilot store decides who holds the lease before admission runs.
			const claim = pilot
				? unwrapOrganizationAttempt(
						await pilot.organizationAttemptClaim({
							orgId: workItem.orgId,
							workItemId: workItem.id,
							executorType: executor.type,
							executorId: executor.id,
							sessionId:
								executor.type === "external_agent"
									? executor.sessionId
									: undefined,
							externalSessionKey: external?.externalSessionKey,
							now: startedAt,
						}),
					)
				: undefined;
			recordPhase("pilotClaim");
			const admissionOptions = { workSnapshot: workItem, recordPhase };
			let admission: Awaited<ReturnType<typeof admitWorkAttempt>> | undefined;
			let started: Awaited<ReturnType<typeof startWorkItemAttempt>>;
			try {
				admission =
					executor.type === "external_agent"
						? await admitWorkAttempt(
								context.db,
								{
									workItem,
									executor,
									externalSessionKey: external!.externalSessionKey,
									expectedCostUsd: forecast.expectedCostUsd,
									leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
									now: startedAt,
								},
								admissionOptions,
							)
						: await admitWorkAttempt(
								context.db,
								{
									workItem,
									executor,
									leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
									now: startedAt,
								},
								admissionOptions,
							);
				// Use the prepared claims: the shared reservations are inserted
				// only when the start batch commits.
				if (pilot && claim)
					unwrapOrganizationAttempt(
						await (
							pilot as unknown as OrganizationWorkStateRuntime
						).organizationResourceReserve({
							orgId: workItem.orgId,
							workItemId: workItem.id,
							fence: claim.fence,
							resources: admission.resourceClaims,
							now: startedAt,
							expiresAt: admission.expiresAt,
						}),
					);
				recordPhase("pilotReserve");
				started = await startWorkItemAttempt(context, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					admissionId: admission.id,
					admission,
					executor,
					sessionId:
						executor.type === "external_agent" ? executor.sessionId : undefined,
					externalSessionKey: external?.externalSessionKey,
					runId: input.runId,
					expiresAt: admission.expiresAt,
					metadata: external
						? toJsonRecord(
								stampExternalAgentMetadata(external, {
									...input.metadata,
									...forecast,
								}),
							)
						: input.metadata
							? toJsonRecord(input.metadata)
							: undefined,
					startedAt,
					recordPhase,
				});
			} catch (error) {
				if (pilot && claim) {
					// A failure reaching the owner store must not skip shared cleanup.
					const cleanup = await Promise.allSettled([
						pilot.organizationAttemptRelease({
							orgId: workItem.orgId,
							workItemId: workItem.id,
							fence: claim.fence,
						}),
						admission &&
							releaseWorkAdmissionHolds(context.db, {
								orgId: workItem.orgId,
								admissionId: admission.id,
								now: new Date().toISOString(),
							}),
					]);
					for (const result of cleanup) {
						if (result.status === "rejected")
							console.warn("Work start cleanup failed", {
								workItemId: workItem.id,
								admissionId: admission?.id,
								error: result.reason,
							});
					}
				}
				throw error;
			}
			if (pilot && claim)
				unwrapOrganizationAttempt(
					await pilot.organizationAttemptConfirm({
						orgId: workItem.orgId,
						workItemId: workItem.id,
						fence: claim.fence,
						attemptId: started.attempt.id,
						expiresAt: started.attempt.expiresAt ?? startedAt,
					}),
				);
			recordPhase("pilotConfirm");
			if (!input.repository) return started;
			const repository = await provisionWorkAttemptRepository({
				artifacts: context.env.ARTIFACTS,
				enabled: true,
				request: input.repository,
				workItemId: workItem.id,
				workItemVersion: workItem.version,
				admissionSpecRevision: workItem.admissionSpecRevision,
				admissionId: admission.id,
				attemptId: started.attempt.id,
			});
			const attempt = await recordWorkAttemptRepository(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: started.attempt.id,
				executor,
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				repository,
				recordedAt: repository.observedAt,
			});
			recordPhase("repository");
			return { ...started, attempt, repository };
		} catch (error) {
			rethrowAttemptWriteError(error);
		} finally {
			console.info("work_start_attempt_timing", {
				durationMs: Date.now() - beganAt,
				phases,
			});
		}
	},
);

export const grantLaneAttemptProcedure = authOs
	.use(
		withAuthorization(
			{
				handlerOwnedUserAuthorization:
					"Only an accountable Work owner, organization owner, admin, verified designated LEAD or authorized supervisor tedi can grant a retry",
			},
			"mcp:work.write",
		),
	)
	.grantLaneAttempt.handler(async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const external = await verifiedExternalAgent(context, workItem.orgId);
		if (
			external &&
			(workItem.disposition !== "accepted" ||
				workItem.workKind !== "coding" ||
				!(await isOrganizationOwnerLeadAgent(
					context.db,
					workItem.orgId,
					external.executor.id,
				)) ||
				ownerOnlyCompletionProblem(
					workItem,
					await getRunnerChecks(context.db, workItem.orgId),
				))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the organization's designated LEAD can grant an agent retry on accepted coding Work within the owner's delegation",
			);
		const failureLimit = input.expectedWorkItemVersion !== undefined;
		if (external && failureLimit)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only a person can act on this hold",
			);
		let requireAccountableOwner = false;
		let actor: Parameters<typeof grantLaneAttempt>[1]["actor"];
		if (external) {
			actor = external.executor;
		} else if (failureLimit && context.tediId && context.authType !== "user") {
			// A supervisor tedi acts on the hold under its own identity only when
			// a person set its tool policy to delegated Work writes, and only as
			// the accountable owner or with the Work admin scope an owner or admin
			// would hold.
			const tedi = await assertTediAccess(
				context,
				context.tediId,
				workItem.orgId,
			);
			if (tedi.toolPolicy?.delegatedWork !== "write")
				throw createError(
					ErrorCodes.FORBIDDEN,
					"This tedi's tool policy does not allow Work decisions",
				);
			if (tedi.toolPolicy.workAttemptGrant !== undefined) {
				// A person enabled the grant policy: it alone decides which Work
				// this tedi may re-arm, and it never reaches high risk Work.
				const refusal = tediAttemptGrantRefusal(
					tedi,
					workItem,
					workItem.projectId
						? await getProjectById(context.db, workItem.projectId)
						: null,
				);
				if (refusal) throw createError(ErrorCodes.FORBIDDEN, refusal);
			} else {
				requireAccountableOwner = !hasScope(
					context.tediScopes ?? [],
					"mcp:work.admin",
				);
				if (
					requireAccountableOwner &&
					(workItem.accountableOwnerType !== "tedi" ||
						workItem.accountableOwnerId !== tedi.id)
				)
					throw createError(
						ErrorCodes.FORBIDDEN,
						"Only the Work owner or a tedi with Work admin scope can act on this hold",
					);
			}
			actor = { type: "tedi", id: tedi.id };
		} else if (failureLimit) {
			const member = await verifiedActiveUserMembership(
				context,
				workItem.orgId,
			);
			requireAccountableOwner =
				member.role !== "owner" && member.role !== "admin";
			if (
				requireAccountableOwner &&
				(workItem.accountableOwnerType !== "user" ||
					workItem.accountableOwnerId !== member.userId)
			)
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the Work owner or an organization owner or admin can act on this hold",
				);
			actor = { type: "user", id: member.userId };
		} else {
			actor = {
				type: "user",
				id: await requireOwnerAdminWorkItemAuthor(
					context,
					workItem.orgId,
					"Granting a lane Attempt",
				),
			};
		}
		try {
			return await grantLaneAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				actor,
				expectedWorkItemVersion:
					input.expectedWorkItemVersion ?? workItem.version,
				requireFailureLimit: failureLimit,
				requireAccountableOwner,
				reason: input.reason,
				now: new Date().toISOString(),
			});
		} catch (error) {
			rethrowAttemptWriteError(error);
		}
	});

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

export const listAttemptsProcedure = factoryOs.listAttempts.handler(
	async ({ input, context }) => {
		const request =
			input.nativeStewardCloseout !== undefined
				? normalizeNativeStewardCloseoutInput({
						nativeStewardCloseout: input.nativeStewardCloseout,
					})
				: { id: input.id, nativeStewardCloseout: undefined };
		if (request.nativeStewardCloseout)
			await assertNativeStewardCloseout(context, {
				id: request.id,
				nativeStewardCloseout: request.nativeStewardCloseout,
			});
		const workItem = await assertWorkItemAccess(
			context,
			await resolveWorkItemId(context, request.id),
		);
		const cursor = "cursor" in input ? input.cursor : undefined;
		const resolver = createCommitResolver(context.db);
		return listWorkItemAttempts(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			cursor: cursor ? { startedAt: cursor.at, id: cursor.id } : undefined,
			limit: "limit" in input ? input.limit : 1,
		}).then(async (page) => {
			await resolver.resolveMany(
				page.data.flatMap((row) => settlementCommitShas(row.metadata)),
			);
			return {
				data: await Promise.all(
					page.data.map(async (row) => ({
						...row,
						runtimeState: presentedAttemptRuntimeState(row.runtimeState),
						metadata: await canonicalSettlementMetadata(resolver, row.metadata),
					})),
				),
				nextCursor: page.nextCursor
					? { at: page.nextCursor.startedAt, id: page.nextCursor.id }
					: null,
			};
		});
	},
);

export const listAttemptCliProjectionProcedure =
	cliLedgerOs.listAttemptCliProjection.handler(async ({ input, context }) => {
		const resolver = createCommitResolver(context.db);
		if ("workItemIds" in input) {
			const pages = await listWorkItemAttemptPages(
				context.db,
				requireOrgId(context),
				input.workItemIds,
				input.limit,
			);
			await resolver.resolveMany(
				pages.flatMap((page) =>
					page.data.flatMap((row) => settlementCommitShas(row.metadata)),
				),
			);
			return {
				data: [],
				nextCursor: null,
				pages: await Promise.all(
					pages.map(async (page) => ({
						...page,
						data: await Promise.all(
							page.data.map(async (row) => ({
								...row,
								metadata: await canonicalSettlementMetadata(
									resolver,
									row.metadata,
								),
							})),
						),
						nextCursor: page.nextCursor
							? { at: page.nextCursor.startedAt, id: page.nextCursor.id }
							: null,
					})),
				),
			};
		}
		const w = await assertWorkItemAccess(context, input.id);
		const p = await listWorkItemAttempts(context.db, {
			orgId: w.orgId,
			workItemId: w.id,
			cursor: input.cursor
				? { startedAt: input.cursor.at, id: input.cursor.id }
				: undefined,
			limit: input.limit,
		});
		await resolver.resolveMany(
			p.data.flatMap((row) => settlementCommitShas(row.metadata)),
		);
		return ListWorkAttemptCliProjectionResultSchema.parse({
			data: await Promise.all(
				p.data.map(async (row) =>
					WorkAttemptCliRowSchema.strip().parse({
						...row,
						runtimeState: presentedAttemptRuntimeState(row.runtimeState),
						runnerMetrics: row.metadata.runnerMetrics,
						route: WorkAttemptCliRouteSchema.safeParse(row.metadata.routing)
							.data,
						checkoutRepository: WorkAttemptCheckoutRepositorySchema.safeParse(
							row.metadata.checkoutRepository,
						).data,
						metadata: await canonicalSettlementMetadata(resolver, row.metadata),
					}),
				),
			),
			nextCursor: p.nextCursor
				? { at: p.nextCursor.startedAt, id: p.nextCursor.id }
				: null,
		});
	});

function refuseAttemptRuntimePilot(context: { env: object }, orgId: string) {
	if (organizationAttemptPilot(context.env, orgId))
		throw createError(
			ErrorCodes.CONFLICT,
			"Pausing and resuming Attempts is not available yet for an organization on the Attempt runtime pilot",
		);
}

function presentPausedAttempt(result: {
	attempt: WorkAttempt;
	pause: WorkAttemptPause;
}) {
	return {
		attempt: {
			...result.attempt,
			runtimeState: presentedAttemptRuntimeState(result.attempt.runtimeState),
		},
		pause: result.pause,
	};
}

export const pauseAttemptProcedure = factoryOs.pauseAttempt.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		refuseAttemptRuntimePilot(context, workItem.orgId);
		const target = input.attemptId
			? await getRecordedWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: input.attemptId,
				})
			: await findCurrentWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					state: "running",
				});
		if (!target)
			throw createError(
				ErrorCodes.CONFLICT,
				"No running Attempt on this Work Item to pause",
			);
		// The Attempt's own agent may pause it from any of its runner sessions
		// (the machine's scheduler runs in another process); anyone else must
		// be allowed to stop the run.
		const actor = await verifiedActiveWorkActor(context, workItem.orgId);
		const holder =
			actor.type !== "user" &&
			actor.type === target.executorType &&
			actor.id === target.executorId
				? { type: actor.type, id: actor.id }
				: undefined;
		const requester = holder
			? actor
			: await workItemStewardActor(context, workItem, "completion");
		try {
			return presentPausedAttempt(
				await pauseWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: target.id,
					requester: {
						type: requester.type,
						id: requester.id,
						sessionId:
							"sessionId" in requester ? requester.sessionId : undefined,
					},
					holder,
					reason: input.reason,
					expectedWorkItemVersion: input.expectedWorkItemVersion,
					holdMs:
						input.holdMinutes === undefined
							? undefined
							: input.holdMinutes * 60_000,
				}),
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const resumeAttemptProcedure = factoryOs.resumeAttempt.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		refuseAttemptRuntimePilot(context, workItem.orgId);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
		const attemptId =
			input.attemptId ??
			(
				await findCurrentWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					state: PAUSED_ATTEMPT_RUNTIME_STATE,
				})
			)?.id;
		if (!attemptId)
			throw createError(
				ErrorCodes.CONFLICT,
				"No paused Attempt on this Work Item to resume",
			);
		try {
			return presentPausedAttempt(
				await resumeWorkItemAttempt(context.db, {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId,
					executor,
					sessionId:
						executor.type === "external_agent" ? executor.sessionId : undefined,
					externalSessionKey: external?.externalSessionKey,
					leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
				}),
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);
