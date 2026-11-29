/**
 * Run log and steering: a runner reports the steps of its run, people and
 * tedis read them, and the Work Item's owner or steward sends a follow-up or
 * stops the run.
 */

import {
	appendWorkAttemptSteps,
	listWorkAttemptSteps,
	sendWorkAttemptMessage,
} from "@tedix/db/queries/work-items/attempt-steps";
import { getAuthoritativeWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { findWorkToolApprovalWait } from "@tedix/db/queries/work-items/tool-approval-wait";
import { verifiedActiveWorkActor } from "../work-items-principal";
import {
	WORK_RUN_STEER_SCOPE,
	type WorkAttemptRunCapabilities,
	type WorkAttemptRunnerInfo,
} from "@tedix/api-contract/schemas/work-attempt-steps";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type {
	WorkAttemptMessageRow,
	WorkAttemptStepRow,
} from "@tedix/db/schema/work-items";
import { writeRunSteeringRecord } from "../../../services/machine-change-records";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	withAuthorization,
} from "../../orpc";
import { withTimeout } from "../kernel/runtime-shared";
import { resolveAttemptIdentity } from "./factory-lifecycle";
import {
	assertWorkItemAccess,
	authOs,
	rethrowWorkItemWriteError,
	workItemStewardActor,
} from "./policy-helpers";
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

function pendingMessage(row: WorkAttemptMessageRow) {
	return {
		id: row.id,
		kind: row.kind,
		body: row.body,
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
			};
		} catch (error) {
			rethrowWorkItemWriteError(error);
		}
	},
);

function nonEmptyString(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

const STARTED_STEP_PATTERN =
	/^Started\s+(\S+)\s+(\S+)\s+on\s+(.+?)\s+with\s+model\s+(.+)$/;

function parseStartedStep(steps: Pick<WorkAttemptStepRow, "kind" | "text">[]) {
	const started = steps.find((step) => step.kind === "started");
	if (!started) return null;
	const match = STARTED_STEP_PATTERN.exec(started.text.trim());
	if (!match) return null;
	return {
		harness: match[1] || null,
		harnessVersion: match[2] || null,
		machine: match[3] || null,
		model: match[4] || null,
	};
}

export function describeWorkAttemptRun(
	attempt: {
		executorType: string;
		externalSessionKey: string | null;
		metadata: unknown;
	},
	steps: Pick<WorkAttemptStepRow, "kind" | "text">[],
): {
	runner: WorkAttemptRunnerInfo;
	capabilities: WorkAttemptRunCapabilities;
} {
	const metadata = isRecord(attempt.metadata) ? attempt.metadata : {};
	const routing = isRecord(metadata.routing) ? metadata.routing : {};
	const started = parseStartedStep(steps);
	const sessionPrefix =
		typeof attempt.externalSessionKey === "string" &&
		attempt.externalSessionKey.includes(":")
			? attempt.externalSessionKey.split(":")[0] || null
			: null;
	const harness =
		nonEmptyString(metadata.agentHarness) ??
		nonEmptyString(routing.executor) ??
		sessionPrefix ??
		started?.harness ??
		(attempt.executorType === "tedi" ? "tedi" : null);
	const runner: WorkAttemptRunnerInfo = {
		harness,
		harnessVersion:
			nonEmptyString(metadata.harnessVersion) ??
			started?.harnessVersion ??
			null,
		model: nonEmptyString(routing.model) ?? started?.model ?? null,
		modelProvider: nonEmptyString(routing.modelProvider) ?? null,
		machine: nonEmptyString(metadata.machineName) ?? started?.machine ?? null,
	};
	const isLane =
		metadata.lane === true ||
		nonEmptyString(routing.executor) !== null ||
		started !== null;

	let capabilities: WorkAttemptRunCapabilities;
	if (harness === "codex" || harness === "claude-code") {
		capabilities = {
			steps: "live",
			stepsNote: null,
			followUp: true,
			followUpNote: null,
			interrupt: true,
			interruptNote: null,
			stop: true,
			stopNote: null,
		};
	} else if (harness === "opencode") {
		capabilities = {
			steps: "live",
			stepsNote: null,
			followUp: true,
			followUpNote: null,
			interrupt: false,
			interruptNote: "OpenCode applies follow-ups after the current turn ends.",
			stop: true,
			stopNote: null,
		};
	} else if (harness === "devin") {
		capabilities = {
			steps: "live",
			stepsNote:
				"Devin reports tool calls live and assistant messages when each turn ends.",
			followUp: false,
			followUpNote: "Devin runs do not accept follow-ups.",
			interrupt: false,
			interruptNote: "Devin runs do not accept follow-ups.",
			stop: true,
			stopNote: null,
		};
	} else if (harness === "tedi") {
		capabilities = isLane
			? {
					steps: "live",
					stepsNote: null,
					followUp: true,
					followUpNote: null,
					interrupt: false,
					interruptNote:
						"A tedi turn runs durably; follow-ups start after the current turn finishes.",
					stop: true,
					stopNote: "Stopping ends local workspace access and cancels the run.",
				}
			: {
					steps: "none",
					stepsNote: "This runner does not report live steps.",
					followUp: false,
					followUpNote: "This runner does not accept follow-ups.",
					interrupt: false,
					interruptNote: "This runner does not accept follow-ups.",
					stop: false,
					stopNote: "This runner cannot be stopped from the task page.",
				};
	} else if (attempt.executorType === "external_agent") {
		capabilities = {
			steps: "none",
			stepsNote: "This runner does not report live steps yet.",
			followUp: true,
			followUpNote: null,
			interrupt: false,
			interruptNote:
				"This runner applies follow-ups after the current turn ends.",
			stop: true,
			stopNote: null,
		};
	} else {
		capabilities = {
			steps: "none",
			stepsNote: "This runner does not report live steps.",
			followUp: false,
			followUpNote: "This runner does not accept follow-ups.",
			interrupt: false,
			interruptNote: "This runner does not accept follow-ups.",
			stop: false,
			stopNote: "This runner cannot be stopped from the task page.",
		};
	}
	return { runner, capabilities };
}

export const listAttemptStepsProcedure = readerOs.listAttemptSteps.handler(
	async ({ input, context }) => {
		const workItem = await assertWorkItemAccess(context, input.id);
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
						.catch(() => null));
				const hasPendingFeedback = messages.some(
					(message) =>
						message.kind === "follow_up" && message.appliedAt === null,
				);
				const liveRoute =
					current &&
					(await workstationFeedbackRoute(context, target, current, true).catch(
						() => null,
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
						).catch(() => null));
					if (route)
						messages = await withTimeout(
							reconcileWorkstationFeedback(context, target, route, messages),
							1_000,
							"Repository feedback receipt read",
						).catch(() => messages);
				}
			}
			return {
				attemptId: result.attemptId,
				live: result.live,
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
		).catch(() => null);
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
	const message = await sendWorkAttemptMessage(context.db, {
		orgId: workItem.orgId,
		workItemId: workItem.id,
		attemptId: params.attemptId,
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
		steerRun(context, { id: input.id, kind: "stop", body: "" }),
);
