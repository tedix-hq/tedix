/**
 * Run log and steering: a runner reports the steps of its run, people and
 * tedis read them, and the Work Item's owner or steward sends a follow-up or
 * stops the run.
 */

import { isPlatformPrincipal } from "@tedix/auth/types";
import { announceCommittedSupervisorChange } from "@tedix/db/core-store/work-change";
import { getLogStores } from "@tedix/db/log-stores";
import { findKernelRuntimeRunByChild } from "@tedix/db/queries/kernel-run-reads";
import { copySettledWorkAttemptSteps } from "@tedix/db/queries/work-items/attempt-step-archive";
import { appendWorkAttemptSteps } from "@tedix/db/queries/work-items/attempt-step-writes";
import { getWorkUsageHold } from "@tedix/db/queries/work-items/comments";
import { listWorkAttemptSteps } from "@tedix/db/queries/work-items/attempt-step-reads";
import {
	findWorkAttemptForSteps,
	isWorkAttemptLive,
} from "@tedix/db/queries/work-items/attempt-liveness";
import { sendWorkAttemptMessage } from "@tedix/db/queries/work-items/attempt-messages";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-authority";
import { settleWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-settlement";
import { listWorkItemEvidence } from "@tedix/db/queries/work-items/evidence";
import { AGENT_RUN_SCREENSHOT_CLAIM } from "@tedix/api-contract/schemas/work-agent-runs";
import { findWorkToolApprovalWait } from "@tedix/db/queries/work-items/tool-approval-wait";
import { verifiedActiveWorkActor } from "../work-items-principal";
import {
	WORK_ATTEMPT_MESSAGE_BODY_MAX,
	WORK_RUN_STEER_SCOPE,
} from "@tedix/api-contract/schemas/work-attempt-steps";
import { describeWorkAttemptRun } from "@tedix/api-contract/utils/work-attempt-run";
import type { WorkAttemptMessageRow } from "@tedix/db/schema/work-attempt-activity";
import { withTimeout } from "@tedix/worker-kit/with-timeout";
import { writeRunSteeringRecord } from "../../../services/machine-change-records";
import { requireOrgId } from "../../org-scope";
import { AUTHZ, withAuthorization } from "../../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../../orpc";
import { resolveAttemptIdentity } from "./attempt-start";
import { kernelChildStopper } from "../kernel-runtime/delegation-runners";
import { resolveDelegationWorkItemId } from "../kernel/delegation-work-item-link";
import { desktopRunTarget, isDesktopRunScreenshot } from "./work-item-evidence";
import { assertWorkItemAccess, resolveWorkItemId } from "./access-guards";
import { authOs } from "./work-authorization";
import { rethrowWorkItemWriteError } from "./work-item-errors";
import { workItemStewardActor } from "./steward-policy";
import {
	dispatchWorkstationFeedback,
	reconcileWorkstationFeedback,
	requireWorkstationFeedbackAuthor,
	workstationFeedbackRoute,
} from "./workstation-feedback";

const runnerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"Only the executor holding the Attempt may report its steps; the handler checks organization scope and the Attempt fence",
		},
		"mcp:work.write",
	),
);
const readerOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The handler verifies Work Item organization access before reading the run's rows",
		},
		"mcp:work.read",
		WORK_RUN_STEER_SCOPE,
	),
);
const steeringOs = authOs.use(
	withAuthorization(
		{
			handlerOwnedUserAuthorization:
				"The handler checks organization scope and requires the owner, steward or live delegating parent Attempt",
		},
		"mcp:work.write",
		WORK_RUN_STEER_SCOPE,
	),
);

function nativeTediRunId(attempt: {
	executorType: string;
	executorId: string;
	runId: string | null;
}): string | undefined {
	if (
		attempt.executorType === "tedi" &&
		attempt.runId?.startsWith(`${attempt.executorId}:mcp:`)
	)
		return attempt.runId;
}

function feedbackFailure<T = null>(
	event: string,
	target: { workItemId: string; attemptId: string },
	fallback: T = null as T,
) {
	return (error: unknown): T => {
		console.warn(event, {
			workItemId: target.workItemId,
			attemptId: target.attemptId,
			errorClass: error instanceof Error ? error.name : typeof error,
			error: error instanceof Error ? error.message : String(error),
		});
		return fallback;
	};
}

function pendingMessage(row: WorkAttemptMessageRow) {
	return {
		id: row.id,
		kind: row.kind,
		// Rows saved before owner-update prompts were bounded can be longer; an
		// over-limit body would fail every step report and turn-end read.
		body:
			row.body.length > WORK_ATTEMPT_MESSAGE_BODY_MAX
				? `${row.body.slice(0, WORK_ATTEMPT_MESSAGE_BODY_MAX - 1)}…`
				: row.body,
		senderType: row.senderType,
		senderId: row.senderId,
		interrupt: row.interrupt,
		createdAt: row.createdAt,
	};
}

function storedMessage(row: WorkAttemptMessageRow) {
	return {
		...pendingMessage(row),
		deliveredAt: row.deliveredAt,
		appliedAt: row.appliedAt,
	};
}

export const appendAttemptStepsProcedure = runnerOs.appendAttemptSteps.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
		const { executor, external } = await resolveAttemptIdentity(
			context,
			workItem.orgId,
		);
		try {
			const result = await appendWorkAttemptSteps(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				executor: { type: executor.type, id: executor.id },
				sessionId:
					executor.type === "external_agent" ? executor.sessionId : undefined,
				externalSessionKey: external?.externalSessionKey,
				steps: input.steps,
				appliedMessageIds: input.appliedMessageIds,
			});
			// Open run views read the new steps.
			if (result.accepted > 0)
				announceCommittedSupervisorChange(workItem.orgId, "steps");
			if (
				result.accepted > 0 &&
				workItem.accountableOwnerType === "user" &&
				workItem.accountableOwnerId &&
				input.steps.some((step) => step.kind === "file_change")
			) {
				const accountableOwnerId = workItem.accountableOwnerId;
				const push = import("../../../services/work-coding-push")
					.then(({ deliverWorkAttemptStepPush }) =>
						deliverWorkAttemptStepPush(context, {
							workItem: {
								id: workItem.id,
								orgId: workItem.orgId,
								projectId: workItem.projectId,
								accountableOwnerType: "user",
								accountableOwnerId,
							},
							attemptId: input.attemptId,
							steps: input.steps,
						}),
					)
					.catch((error) => {
						console.warn("work_attempt_step_push_failed", {
							attemptId: input.attemptId,
							error: error instanceof Error ? error.message : String(error),
						});
					});
				context.waitUntil?.(push);
			}
			return {
				approvalWait:
					executor.type === "external_agent"
						? await findWorkToolApprovalWait(context.db, {
								orgId: workItem.orgId,
								workItemId: workItem.id,
								workVersion: workItem.version,
								attemptId: input.attemptId,
								now: new Date().toISOString(),
							})
						: undefined,
				accepted: result.accepted,
				pending: result.pending.map(pendingMessage),
				inspections: result.inspections.map((row) => ({
					id: row.id,
					operation: row.operation,
					path: row.path,
					expiresAt: row.expiresAt,
				})),
			};
		} catch (error) {
			rethrowWorkItemWriteError(error, { attemptId: input.attemptId });
		}
	},
);

export const copySettledAttemptStepsProcedure = authOs.copySettledAttemptSteps
	.use(AUTHZ.platformAdmin)
	.handler(async ({ input, context }) => {
		// A trusted transport alone does not confer operator authority.
		if (!isPlatformPrincipal(context))
			throw createError(ErrorCodes.FORBIDDEN, "Platform operator required");
		const orgId = requireOrgId(context);
		// The Worker request is inside withCoreStore; context.db also registers
		// the same LOGS_DB writer and read partitions used by the merged reader.
		const core = context.db;
		const logs = getLogStores(core)?.logs;
		if (!logs)
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The LOGS_DB writer is not configured",
			);
		try {
			return await copySettledWorkAttemptSteps(core, logs, {
				orgId,
				workItemId: input.id,
				attemptId: input.attemptId,
				afterSeq: input.afterSeq,
			});
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	});

export const listAttemptStepsProcedure = readerOs.listAttemptSteps.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(
			context,
			await resolveWorkItemId(context, input.id),
		);
		const desktop = desktopRunTarget(context, workItem);
		if (context.tediId && workItem.metadata?.localDesktop && !desktop)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Only this local run's supervising tedi can read its result",
			);
		try {
			const result = await listWorkAttemptSteps(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.id,
				attemptId: input.attemptId,
				afterSeq: input.afterSeq,
				mode: input.mode,
				limit: input.limit,
			});
			const described = result.attempt
				? describeWorkAttemptRun(result.attempt, result.steps)
				: undefined;
			let repositoryFeedback = false;
			let messages = result.messages;
			if (
				result.attemptId &&
				result.attempt?.executorType === "tedi" &&
				result.attempt.runId
			) {
				const target = {
					orgId: workItem.orgId,
					workItemId: workItem.id,
					attemptId: result.attemptId,
				};
				const current =
					result.live &&
					(await requireWorkstationFeedbackAuthor(context, workItem.orgId)
						.then(async (allowed) => {
							if (
								!allowed ||
								(await workItemStewardActor(context, workItem, "completion"))
									.type !== "user"
							)
								return null;
							return getAuthoritativeWorkItemAttempt(context.db, target);
						})
						.catch(
							feedbackFailure("work_attempt_feedback_route_failed", target),
						));
				const hasPendingFeedback = messages.some(
					(message) =>
						message.kind === "follow_up" && message.appliedAt === null,
				);
				const liveRoute =
					current &&
					(await workstationFeedbackRoute(context, target, current, true).catch(
						feedbackFailure("work_attempt_feedback_route_failed", target),
					));
				repositoryFeedback = Boolean(liveRoute);
				if (hasPendingFeedback) {
					const route =
						liveRoute ||
						(await workstationFeedbackRoute(
							context,
							target,
							result.attempt,
							false,
						).catch(
							feedbackFailure("work_attempt_feedback_route_failed", target),
						));
					if (route)
						messages = await withTimeout(
							reconcileWorkstationFeedback(context, target, route, messages),
							1_000,
							"Repository feedback receipt read",
						).catch(
							feedbackFailure(
								"work_attempt_feedback_receipt_read_failed",
								target,
								messages,
							),
						);
				}
			}
			const desktopEvidence =
				desktop && result.attemptId
					? await listWorkItemEvidence(context.db, {
							orgId: workItem.orgId,
							workItemId: workItem.id,
							attemptId: result.attemptId,
							claimKey: AGENT_RUN_SCREENSHOT_CLAIM,
							limit: 10,
						})
					: undefined;
			const usageHold = result.attemptId
				? null
				: await getWorkUsageHold(
						context.db,
						workItem,
						new Date().toISOString(),
					);
			return {
				attemptId: result.attemptId,
				live: result.live,
				...(usageHold ? { usageHold } : {}),
				...(desktop
					? {
							desktopResult: {
								outcome: result.outcome,
								summary: result.attempt?.summary?.slice(0, 4_000) ?? null,
								screenshots: (desktopEvidence?.data ?? [])
									.filter((row) =>
										isDesktopRunScreenshot(row, desktop.workspaceId),
									)
									.slice(0, 5)
									.map(({ id, uri }) => ({ id, uri })),
							},
						}
					: {}),
				steps: result.steps.map((step) => ({
					seq: step.seq,
					at: step.at,
					kind: step.kind,
					text: step.text,
					...(step.choices?.length ? { choices: step.choices } : {}),
				})),
				messages: messages.map(storedMessage),
				earliestSeq: result.earliestSeq,
				latestSeq: result.latestSeq,
				replayMode: result.replayMode,
				cursorReset: result.cursorReset,
				hasMore: result.hasMore,
				...(described
					? {
							runner: described.runner,
							capabilities: {
								...described.capabilities,
								...(result.attempt && nativeTediRunId(result.attempt)
									? { stop: true, stopNote: null }
									: {}),
								...(repositoryFeedback ? { repositoryFeedback: true } : {}),
							},
						}
					: {}),
			};
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

async function steerRun(
	context: BaseContext,
	params: {
		id: string;
		attemptId?: string;
		kind: "follow_up" | "stop";
		body: string;
		interrupt?: boolean;
		clientRequestId?: string;
		repositoryFeedbackRequestId?: string;
	},
) {
	const workItem = await assertWorkItemAccess(context, params.id);
	let actor;
	const delegation = workItem.metadata?.childDelegation as
		| { parentAttemptId?: string }
		| undefined;
	if (
		delegation?.parentAttemptId &&
		workItem.parentWorkItemId &&
		(context.externalAgentPrincipalId ||
			context.ownerHostSessionId ||
			context.tediId)
	) {
		const parent = await verifiedActiveWorkActor(context, workItem.orgId);
		if (parent.type !== "user") {
			await getAuthoritativeWorkItemAttempt(context.db, {
				orgId: workItem.orgId,
				workItemId: workItem.parentWorkItemId,
				attemptId: delegation.parentAttemptId,
				executor: parent,
				sessionId: parent.sessionId,
				externalSessionKey:
					parent.type === "external_agent"
						? parent.externalSessionKey
						: undefined,
			});
			actor = parent;
		}
	}
	actor ??= await workItemStewardActor(context, workItem, "completion");
	if (params.repositoryFeedbackRequestId && params.clientRequestId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Provide either clientRequestId or repositoryFeedbackRequestId, not both",
		);
	if (params.clientRequestId && !params.attemptId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"Idempotent follow-ups require an exact Attempt",
		);
	if (params.repositoryFeedbackRequestId) {
		if (
			actor.type !== "user" ||
			!(await requireWorkstationFeedbackAuthor(context, workItem.orgId))
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Repository feedback requires secrets management authority",
			);
		if (!params.attemptId || params.kind !== "follow_up" || params.interrupt)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Repository feedback requires an exact Attempt and cannot interrupt it",
			);
		const target = {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			attemptId: params.attemptId,
		};
		const attempt = await getAuthoritativeWorkItemAttempt(
			context.db,
			target,
		).catch(rethrowWorkItemWriteError);
		const route = await workstationFeedbackRoute(
			context,
			target,
			attempt,
			true,
		);
		if (!route)
			throw createError(
				ErrorCodes.CONFLICT,
				"This Attempt has no active repository feedback route",
			);
		const message = await sendWorkAttemptMessage(context.db, {
			...target,
			messageId: params.repositoryFeedbackRequestId,
			kind: "follow_up",
			body: params.body,
			sender: { type: actor.type, id: actor.id },
		});
		if (!message)
			throw createError(
				ErrorCodes.CONFLICT,
				"This Attempt no longer accepts this feedback",
			);
		const current = await getAuthoritativeWorkItemAttempt(context.db, {
			...target,
			executor: { type: "tedi", id: attempt.executorId },
		}).catch(rethrowWorkItemWriteError);
		if (current.runId !== route.childRunId)
			throw createError(
				ErrorCodes.CONFLICT,
				"The tedi run changed before delivery",
			);
		const receipt = await dispatchWorkstationFeedback(
			context,
			target,
			route,
			message,
		).catch(feedbackFailure("work_attempt_feedback_delivery_failed", target));
		if (!receipt)
			throw createError(
				ErrorCodes.CONFLICT,
				"The tedi did not confirm receipt. Retry this feedback while the Attempt is active.",
			);
		return storedMessage(receipt);
	}
	if (params.kind === "follow_up") {
		const run = await listWorkAttemptSteps(context.db, {
			orgId: workItem.orgId,
			workItemId: workItem.id,
			attemptId: params.attemptId,
			limit: 1,
		}).catch(rethrowWorkItemWriteError);
		const capabilities =
			run.attempt &&
			describeWorkAttemptRun(run.attempt, run.steps).capabilities;
		if (capabilities && !capabilities.followUp)
			throw createError(
				ErrorCodes.CONFLICT,
				capabilities.followUpNote ?? "This run does not accept follow-ups",
			);
	}
	const target = { orgId: workItem.orgId, workItemId: workItem.id };
	const stopping =
		params.kind === "stop"
			? await findWorkAttemptForSteps(context.db, target)
			: null;
	if (
		params.kind === "stop" &&
		(!stopping ||
			(params.attemptId && params.attemptId !== stopping.id) ||
			!isWorkAttemptLive(stopping, new Date().toISOString()))
	)
		throw createError(ErrorCodes.CONFLICT, "No run is in progress");

	const nativeRunId = stopping && nativeTediRunId(stopping);
	if (stopping && nativeRunId) {
		const delegatedRun = await findKernelRuntimeRunByChild(context.db, {
			organizationId: workItem.orgId,
			delegatedTediId: stopping.executorId,
			childRunId: nativeRunId,
		});
		if (
			!delegatedRun ||
			(await resolveDelegationWorkItemId(context, delegatedRun)) !== workItem.id
		)
			throw createError(
				ErrorCodes.CONFLICT,
				"This run is no longer linked to the task.",
			);
		const result = await kernelChildStopper({
			context,
			organizationId: workItem.orgId,
			delegatedTediId: stopping.executorId,
			childRunId: nativeRunId,
			childConversationId: delegatedRun.childConversationId,
			reason: "Stopped from the task",
		});
		if (result.outcome !== "succeeded")
			throw createError(
				ErrorCodes.SERVICE_UNAVAILABLE,
				"The tedi runtime did not confirm the stop. Try again.",
			);
	}
	const message = await sendWorkAttemptMessage(context.db, {
		...target,
		attemptId: stopping?.id ?? params.attemptId,
		messageId: params.clientRequestId,
		kind: params.kind,
		body: params.body,
		sender: { type: actor.type, id: actor.id },
		interrupt: params.interrupt,
	});
	if (!message)
		throw createError(
			ErrorCodes.CONFLICT,
			params.kind === "stop"
				? "No run is in progress"
				: "This run no longer accepts a message",
		);
	// A tedi steers over the tedi runtime's service binding, which the MCP
	// gateway never sees, so its steering is recorded here. A member steering
	// through the gateway is recorded there; one steering from the app is not
	// recorded yet.
	if (actor.type === "tedi")
		await writeRunSteeringRecord({
			orgId: workItem.orgId,
			workItemId: workItem.id,
			messageId: message.id,
			tediId: actor.id,
			kind: params.kind,
			interrupt: message.interrupt,
			body: params.body,
		});
	if (stopping && nativeRunId) {
		await settleWorkItemAttempt(context.db, {
			...target,
			attemptId: stopping.id,
			executor: { type: "tedi", id: stopping.executorId },
			outcome: "cancelled",
			summary: "The tedi run was stopped from the task.",
		}).catch(rethrowWorkItemWriteError);
	}
	return storedMessage(message);
}

export const sendAttemptMessageProcedure =
	steeringOs.sendAttemptMessage.handler(({ input, context }) =>
		steerRun(context, {
			id: input.id,
			kind: "follow_up",
			attemptId: input.attemptId,
			body: input.body,
			interrupt: input.interrupt,
			clientRequestId: input.clientRequestId,
			repositoryFeedbackRequestId: input.repositoryFeedbackRequestId,
		}),
	);

export const stopAttemptProcedure = steeringOs.stopAttempt.handler(
	({ input, context }) =>
		steerRun(context, {
			id: input.id,
			attemptId: input.attemptId,
			kind: "stop",
			body: "",
		}),
);
