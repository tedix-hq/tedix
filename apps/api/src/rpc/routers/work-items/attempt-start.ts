import {
	logAttemptMetadataShape,
	safeExceptionTopology,
} from "../../../lib/safe-log-metadata";
import { estimateObservedWorkCost } from "@tedix/db/queries/work-items/work-cost-variance";
import { listWorkItemAttempts } from "@tedix/db/queries/work-items/attempt-reads";
import { recordWorkAttemptRepository } from "@tedix/db/queries/work-items/attempt-repository";
import { toJsonRecord } from "@tedix/db/utils/json";
import { createError, ErrorCodes } from "../../orpc";
import { verifiedExternalAgent } from "../work-items-external-agent-session";
import { stampExternalAgentMetadata } from "../work-items-principal";
import { assertTediAccess } from "../work-items-tedi-access";
import { verifiedActiveUserMembership } from "../work-items-user-membership";
import { assertWorkItemAccess } from "./access-guards";
import { factoryOs } from "./work-authorization";
import { rethrowAttemptWriteError } from "./work-item-errors";
import type { OrganizationWorkStateRuntime } from "@tedix/db/queries/durable-sqlite/organization-work-state-rpc";
import { releaseWorkAdmissionHolds } from "@tedix/db/queries/work-items/resources";
import { admitWorkAttempt, startWorkItemAttempt } from "./attempt-admission";
import {
	organizationAttemptPilot,
	unwrapOrganizationAttempt,
} from "../../../services/organization-interactions";
import {
	findAssignedActiveAttempt,
	isAssignedTediExecutor,
} from "./delegated-assignment";
import { provisionWorkAttemptRepository } from "../../../services/work-artifacts-repository-provision";
import { runnerCostForecast } from "./work-item-readiness";
import { pinnedRouteCreditHold } from "../../../services/pinned-route-credit-hold";
import { WorkAdmissionError } from "@tedix/db/queries/work-items/admissions";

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
			const creditHold = await pinnedRouteCreditHold(context, workItem);
			if (creditHold)
				throw new WorkAdmissionError("budget_blocked", creditHold);
			recordPhase("creditPool");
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
			// The organization store decides who holds the lease before admission runs.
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
								exception: safeExceptionTopology(result.reason),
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
				db: context.db,
				orgId: workItem.orgId,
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
