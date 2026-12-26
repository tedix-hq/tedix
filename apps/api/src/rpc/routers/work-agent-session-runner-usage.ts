import { isRecord } from "@tedix/api-contract/utils/is-record";
import { getExternalAgentPrincipal } from "@tedix/db/queries/external-agent-identity/principal-reads";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { recordRecoveredRunnerUsage } from "@tedix/db/queries/work-items/expired-attempt-cost";
import {
	attemptRunnerMetrics,
	usageFromRunnerSamples,
} from "../../services/attempt-runner-metrics";
import { createError, createReasonedError, ErrorCodes } from "../orpc";
import { requireBoardOwner, writeOs } from "./work-agent-session-layout";

export const reconcileRunnerUsageProcedure =
	writeOs.reconcileRunnerUsage.handler(async ({ context, input }) => {
		const { organizationId: orgId, userId } = requireBoardOwner(context);
		const attempt = await getRecordedWorkItemAttempt(context.db, {
			...input,
			orgId,
		});
		if (!attempt)
			throw createReasonedError(
				ErrorCodes.NOT_FOUND,
				"attempt_not_found",
				"Runner Attempt not found (attempt_not_found)",
			);
		// CONFLICT is retryable: an expired lease is stopped by a later sweep.
		if (!attempt.finishedAt)
			throw createReasonedError(
				ErrorCodes.CONFLICT,
				"attempt_not_stopped",
				"Runner Attempt has not stopped yet (attempt_not_stopped)",
			);
		const routing = attempt.metadata.routing;
		const executor = isRecord(routing) ? (routing.executor ?? null) : null;
		const refusal =
			attempt.executorType !== "external_agent"
				? "not_external_agent"
				: attempt.externalSessionKey !== input.externalSessionKey
					? "session_mismatch"
					: typeof attempt.metadata.machineReporterId !== "string"
						? "no_machine_reporter"
						: executor !== "t3" && executor !== "opencode"
							? "executor_unsupported"
							: undefined;
		if (refusal)
			throw createReasonedError(
				ErrorCodes.PRECONDITION_FAILED,
				refusal,
				`Runner usage cannot be recovered for this Attempt (${refusal})`,
			);
		const principal = await getExternalAgentPrincipal(context.db, {
			organizationId: orgId,
			principalId: attempt.executorId,
		});
		if (principal?.createdByType !== "user" || principal.createdById !== userId)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only the runner's enrolling user can report recovered usage",
			);
		if (attempt.outcome !== "expired" && attempt.outcome !== "failed")
			return { recorded: false };
		const prior = attempt.metadata.runnerMetrics;
		const agentNeverRan = input.usageSamples.length === 0;
		if (
			(attempt.outcome === "failed" || agentNeverRan) &&
			isRecord(prior) &&
			prior.usage
		)
			return { recorded: false };
		const usage = agentNeverRan
			? { input: 0, output: 0, cached: 0, reasoning: 0 }
			: usageFromRunnerSamples(input.usageSamples);
		if (!usage) return { recorded: false };
		const metrics = await attemptRunnerMetrics(
			context,
			null,
			{
				...attempt.metadata,
				runnerTelemetry: {
					executor,
					usage,
					usageSamples: input.usageSamples,
					...(isRecord(attempt.metadata.runnerTelemetry) &&
						typeof attempt.metadata.runnerTelemetry.rateScope === "string" && {
							rateScope: attempt.metadata.runnerTelemetry.rateScope,
						}),
					finishedAt: attempt.startedAt,
				},
			},
			orgId,
		);
		return {
			recorded: await recordRecoveredRunnerUsage(context.db, {
				orgId,
				workItemId: input.workItemId,
				attemptId: input.attemptId,
				metrics,
			}),
		};
	});
