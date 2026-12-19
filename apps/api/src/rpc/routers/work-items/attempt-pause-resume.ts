import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import {
	findCurrentWorkItemAttempt,
	PAUSED_ATTEMPT_RUNTIME_STATE,
	pauseWorkItemAttempt,
	presentedAttemptRuntimeState,
	resumeWorkItemAttempt,
	type WorkAttemptPause,
} from "@tedix/db/queries/work-items/attempt-pause";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import { createError, ErrorCodes } from "../../orpc";
import { verifiedActiveWorkActor } from "../work-items-principal";
import { assertWorkItemAccess } from "./access-guards";
import { workItemStewardActor } from "./steward-policy";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { factoryOs } from "./work-authorization";
import {
	organizationAttemptPilot,
	unwrapOrganizationAttempt,
} from "../../../services/organization-interactions";
import {
	WORK_ATTEMPT_LEASE_TTL_MS,
	resolveAttemptIdentity,
} from "./attempt-start";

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
		if (!target) {
			if (input.attemptId)
				throw createError(ErrorCodes.NOT_FOUND, "Attempt not found");
			throw createError(
				ErrorCodes.CONFLICT,
				"No running Attempt on this Work Item to pause",
			);
		}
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
		const pause = {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			attemptId: target.id,
			requester: {
				type: requester.type,
				id: requester.id,
				sessionId: "sessionId" in requester ? requester.sessionId : undefined,
			},
			holder,
			reason: input.reason,
			expectedWorkItemVersion: input.expectedWorkItemVersion,
			holdMs:
				input.holdMinutes === undefined
					? undefined
					: input.holdMinutes * 60_000,
		};
		try {
			// A pilot organization's lease lives in its organization store,
			// which pauses the shared Attempt and holds the lease with it.
			const pilot = organizationAttemptPilot(context.env, workItem.orgId);
			return presentPausedAttempt(
				pilot
					? unwrapOrganizationAttempt(
							await pilot.organizationAttemptPause(pause),
						)
					: await pauseWorkItemAttempt(context.db, pause),
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

export const resumeAttemptProcedure = factoryOs.resumeAttempt.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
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
		const resume = {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			attemptId,
			executor,
			sessionId:
				executor.type === "external_agent" ? executor.sessionId : undefined,
			externalSessionKey: external?.externalSessionKey,
			leaseTtlMs: WORK_ATTEMPT_LEASE_TTL_MS,
		};
		try {
			const pilot = organizationAttemptPilot(context.env, workItem.orgId);
			return presentPausedAttempt(
				pilot
					? unwrapOrganizationAttempt(
							await pilot.organizationAttemptResume(resume),
						)
					: await resumeWorkItemAttempt(context.db, resume),
			);
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);
