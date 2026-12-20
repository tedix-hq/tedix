import { heartbeatWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-heartbeat";
import { WorkFactoryError } from "@tedix/db/queries/work-items/factory-state";
import {
	organizationAttemptPilot,
	unwrapOrganizationAttempt,
} from "../../../services/organization-interactions";
import { requireOrgId } from "../../org-scope";
import { createErrorWithData, ErrorCodes } from "../../orpc";
import { assertWorkItemAccess } from "./access-guards";
import {
	WORK_ATTEMPT_LEASE_TTL_MS,
	resolveAttemptIdentity,
} from "./attempt-start";
import { factoryOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";

export { settleAttemptProcedure } from "./attempt-settle";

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
