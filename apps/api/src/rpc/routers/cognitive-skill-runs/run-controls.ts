import {
	isMethodAllowed,
	parseCapabilityManifest,
} from "@tedix/api-contract/utils/skill-manifest";
import { getRunArtifact } from "@tedix/db/queries/artifact-reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import {
	isPendingSkillWorkflowAdmission,
	kernelRunStatusToSubmissionOutcome,
	requestRunAbort,
	settleTediSubmission,
} from "../../../kernel/runtime-submission-bridge";
import { callSkillRuntime } from "../../../services/skill-runtime-client";
import { createError, ErrorCodes } from "../../orpc";
import { AUTHZ } from "../../orpc-authorization";
import { withOrg } from "../../org-scope";
import { authedSkills } from "../cognitive-shared";
import { validateConnectionRecoveryReceipt } from "./connection-recovery";
import {
	isRecoverableSkillRuntimeCancelFailure,
	requireWorkflowRunTedi,
	skillRuntimeLifecycleEngine,
	type SkillRuntimeLifecycleResponse,
} from "./shared";

export const skillsRunWorkflowCancel = authedSkills.runWorkflowCancel
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const run = await getSkillRun(
			context.db,
			input.runId,
			orgId,
			context.env.ENVIRONMENT,
		);
		if (!run) throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		requireWorkflowRunTedi(run, input.tediId);
		if (run.status === "skipped")
			return { runId: run.id, status: run.status, engine: null };
		if (isPendingSkillWorkflowAdmission(run)) {
			throw createError(
				ErrorCodes.CONFLICT,
				"WORKFLOW_ADMISSION_PENDING: the engine admission result is still ambiguous; inspect status and retry cancellation once admission is reconciled",
			);
		}

		if (["completed", "failed", "canceled"].includes(run.status)) {
			const outcome = kernelRunStatusToSubmissionOutcome(run.status);
			if (outcome) {
				await settleTediSubmission(context.db, {
					runId: run.id,
					organizationId: orgId,
					outcome,
					expectedWorkflowExecutionEpoch: run.executionEpoch ?? 0,
				});
			}
			return { runId: run.id, status: run.status, engine: null };
		}

		// Durable abort intent BEFORE the runtime RPC: a failed
		// /cancel call no longer loses the operator's intent — recovery honors the
		// stamp. Fail-soft: never blocks the cancel.
		const abort = await requestRunAbort(context.db, {
			runId: run.id,
			organizationId: orgId,
			reason: "skill workflow cancel requested by operator",
		});
		let remote: SkillRuntimeLifecycleResponse;
		try {
			remote = await callSkillRuntime<SkillRuntimeLifecycleResponse>(
				context,
				"/cancel",
				{
					workflowInstanceId: run.workflowInstanceId,
					runId: run.id,
					expectedExecutionEpoch: run.executionEpoch ?? 0,
					rollback: input.rollback,
				},
			);
		} catch (error) {
			if (!abort.requested || !isRecoverableSkillRuntimeCancelFailure(error)) {
				throw error;
			}

			// The intent is durable even though this request did not reach (or get a
			// reply from) the runtime. Re-read first so a terminal engine projection
			// that won the race is never hidden behind a nonterminal acknowledgement.
			const refreshed = await getSkillRun(
				context.db,
				run.id,
				orgId,
				context.env.ENVIRONMENT,
			);
			const finalStatus = refreshed?.status ?? run.status;
			const outcome = kernelRunStatusToSubmissionOutcome(finalStatus);
			if (outcome) {
				await settleTediSubmission(context.db, {
					runId: run.id,
					organizationId: orgId,
					outcome,
					expectedWorkflowExecutionEpoch:
						refreshed?.executionEpoch ?? run.executionEpoch ?? 0,
				});
				return { runId: run.id, status: finalStatus, engine: null };
			}
			return {
				runId: run.id,
				status: finalStatus,
				engine: null,
				cancellation: { state: "stopping" as const, durable: true as const },
			};
		}
		const refreshed = await getSkillRun(
			context.db,
			run.id,
			orgId,
			context.env.ENVIRONMENT,
		);
		const finalStatus = refreshed?.status ?? remote.status;
		const outcome = kernelRunStatusToSubmissionOutcome(finalStatus);
		if (outcome) {
			await settleTediSubmission(context.db, {
				runId: run.id,
				organizationId: orgId,
				outcome,
				expectedWorkflowExecutionEpoch:
					refreshed?.executionEpoch ??
					remote.executionEpoch ??
					run.executionEpoch ??
					0,
			});
		}
		return {
			runId: run.id,
			status: finalStatus,
			engine: skillRuntimeLifecycleEngine(remote),
		};
	});

export const skillsRunWorkflowSendEvent = authedSkills.runWorkflowSendEvent
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const run = await getSkillRun(
			context.db,
			input.runId,
			orgId,
			context.env.ENVIRONMENT,
		);
		if (!run) throw createError(ErrorCodes.NOT_FOUND, "Skill run not found");
		requireWorkflowRunTedi(run, input.tediId);
		if (run.status === "skipped")
			throw createError(
				ErrorCodes.CONFLICT,
				"This run was skipped and never started",
			);
		let payload = input.payload ?? {};
		if (input.type.startsWith("connection_recovery_")) {
			if (
				!/^connection_recovery_[0-9a-f]{24}$/.test(input.type) ||
				!["queued", "running", "paused"].includes(run.status) ||
				run.restartRequestedAt
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Connection recovery is stale or unavailable",
				);
			}
			const epoch = run.executionEpoch ?? 0;
			const artifact = await getRunArtifact(
				context.db,
				{ organizationId: orgId },
				run.id,
				`epochs/${epoch}/controls/${input.type}.json`,
			);
			let value: unknown = null;
			try {
				value = JSON.parse(artifact?.contentInline ?? "null");
			} catch {
				/* fail closed */
			}
			const pending = validateConnectionRecoveryReceipt(
				value,
				epoch,
				input.type,
			);
			if (
				!isMethodAllowed(
					parseCapabilityManifest(run.skillDoc ?? ""),
					pending.namespace,
					pending.method,
				)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Pending operation is outside the run-pinned skill capability manifest",
				);
			}
			const org = await getOrganizationById(context.db, orgId);
			if (!org?.descopeTenantId)
				throw createError(ErrorCodes.CONFLICT, "Connection tenant unavailable");
			const { fetchNamedConnection } =
				await import("../connections/connection-candidates");
			const actingUser = context.descopeUserId ?? context.user?.sub;
			if (
				pending.recovery.scope === "user" &&
				(!actingUser || run.createdBy !== `user:${actingUser}`)
			) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					"Only the run's original personal connection owner may continue it",
				);
			}
			const owner =
				pending.recovery.scope === "user"
					? { userId: actingUser! }
					: { organizationId: orgId, tenantId: org.descopeTenantId };
			const token = await fetchNamedConnection(
				context,
				owner,
				pending.recovery.providerId,
				pending.recovery.connectionInstanceId,
				pending.recovery.scopes,
			);
			if (
				!token ||
				(Number(token.expiresAt ?? 0) > 0 &&
					Number(token.expiresAt) <= Date.now() / 1000)
			) {
				throw createError(
					ErrorCodes.CONFLICT,
					"Reconnect the exact selected account with the required scopes before continuing",
				);
			}
			// Never trust connectionVerified or account selectors submitted by clients.
			payload = { connectionVerified: true, eventType: input.type };
		}
		const result = await callSkillRuntime<{ ok: boolean }>(context, "/event", {
			runId: run.id,
			expectedExecutionEpoch: run.executionEpoch ?? 0,
			type: input.type,
			payload,
		});
		return { ok: result.ok };
	});
