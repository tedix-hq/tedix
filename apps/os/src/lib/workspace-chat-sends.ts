/**
 * Outgoing messages of a workspace chat client and the acknowledgements that
 * answer them: turns, approval decisions, staged reads and queued changes.
 */

import { runsOnOwnAi } from "@tedix/api-contract/schemas/model-fallback";
import { osTimeZone } from "./format";
import type { WorkspaceChatClient } from "./workspace-chat-client";
import { type WorkspaceChatCore, publish, send } from "./workspace-chat-core";
import type {
	ApprovalDecision,
	WorkspaceChatClientMessage,
	WorkspaceChatServerMessage,
} from "./workspace-chat-protocol";
import { notifyOutputChanges } from "./workspace-chat-sequence";
import type { StagedOutputPreview } from "./workspace-chat-staged";
import {
	type ApprovalNotice,
	type ApprovalRun,
	initialWorkspaceChatState,
	markPendingSend,
	markSendFailed,
	messageAccepted,
} from "./workspace-chat-state";
import { applyWorkspaceChatEvents } from "./workspace-chat-turn-events";
import {
	forgetWaitingSend,
	keepWaitingSend,
	waitingSends,
} from "./workspace-chat-waiting";

/** Send a decision and remember what it was for until the object answers. */
export function decide(
	core: WorkspaceChatCore,
	approvalIds: string[],
	decision: ApprovalDecision,
	options?: { likeThis?: boolean; alwaysAllow?: boolean },
): void {
	const run: ApprovalRun = {
		runId: core.newId(),
		decision,
		requests: approvalIds.flatMap(
			(id) => core.state.waiting.find((item) => item.approvalId === id) ?? [],
		),
	};
	const [only] = approvalIds;
	const sent =
		approvalIds.length === 1 && only
			? send(core, {
					type: "decide_approval",
					approvalId: only,
					decision,
					runId: run.runId,
					...(options?.likeThis ? { likeThis: true as const } : {}),
					...(options?.alwaysAllow ? { alwaysAllow: true as const } : {}),
				})
			: send(core, {
					type: "decide_approvals",
					approvalIds,
					decision,
					runId: run.runId,
				});
	if (!sent) return;
	core.runs.set(run.runId, run);
	// A new decision replaces what the last one reported.
	if (approvalIds.length > 1 || core.state.approvalNotice) {
		core.state = {
			...core.state,
			...(approvalIds.length > 1 ? { approvalRun: run } : {}),
			approvalNotice: null,
		};
		publish(core);
	}
}

/** The socket is gone; no answer will come for what was being decided. */
export function changeHistory(
	core: WorkspaceChatCore,
	action: "rewind" | "fork",
	turnId: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const requestId = core.newId();
		const sent =
			core.conversationId !== null &&
			send(core, {
				type: action === "rewind" ? "rewind_conversation" : "fork_conversation",
				conversationId: core.conversationId,
				turnId,
				requestId,
			});
		if (!sent)
			reject(
				new Error("Chat is reconnecting. Try again when it is back online."),
			);
		else core.historyRequests.set(requestId, { resolve, reject });
	});
}

export function abandonRuns(core: WorkspaceChatCore): void {
	for (const request of core.historyRequests.values())
		request.reject(
			new Error("The connection dropped. Check the chat and try again."),
		);
	core.historyRequests.clear();
	core.runs.clear();
	if (!core.state.approvalRun) return;
	core.state = {
		...core.state,
		approvalNotice: {
			kind: "disconnected",
			decision: core.state.approvalRun.decision,
		},
		approvalRun: null,
	};
	publish(core);
}

export function dismissApprovalNotice(core: WorkspaceChatCore): void {
	if (!core.state.approvalNotice) return;
	core.state = { ...core.state, approvalNotice: null };
	publish(core);
}

/** Take over what an earlier page sent and never saw confirmed. */
export function restoreWaitingSends(core: WorkspaceChatCore): void {
	for (const { at, message } of waitingSends(core.options.workspaceId)) {
		const id = message.clientTurnId;
		if (messageAccepted(core.state, id)) {
			forgetWaitingSend(core.options.workspaceId, id);
			continue;
		}
		core.outbox.set(id, message);
		core.restored.add(id);
		if (
			message.conversationId !== null &&
			message.conversationId === core.conversationId &&
			!core.state.pendingSend
		)
			core.state = markPendingSend(core.state, {
				clientTurnId: id,
				text: message.text,
				sentAt: at,
				...(message.focus ? { focus: message.focus } : {}),
			});
		else core.alongside.add(id);
	}
	if (core.outbox.size) publish(core);
}

export function sendTurn(
	core: WorkspaceChatCore,
	input: Parameters<WorkspaceChatClient["sendTurn"]>[0],
): string {
	if (input.newConversation) {
		core.conversationId = null;
		core.stopping = null;
		core.draftEvents = [];
		core.state = {
			...initialWorkspaceChatState(null),
			cursor: core.state.cursor,
			conversations: core.state.conversations,
			conversationsLoaded: core.state.conversationsLoaded,
			models: core.state.models,
		};
		core.replayCursor = null;
		core.catchingUp = true;
		send(core, {
			type: "subscribe",
			conversationId: null,
			cursor: core.state.cursor,
		});
	}
	// Both windows can receive the same reconnect confirmation. The object
	// deduplicates sends by turn id, including after a socket reconnect.
	const clientTurnId = input.resumeReadOfTurnId
		? `resume-read:${input.resumeReadOfTurnId}`
		: core.newId();
	core.state = markPendingSend(core.state, {
		clientTurnId,
		text: input.text,
		sentAt: core.nowFn(),
		...(input.focus ? { focus: input.focus } : {}),
		...(input.pendingFiles?.length ? { files: input.pendingFiles } : {}),
		...(input.retryOfTurnId ? { retryOfTurnId: input.retryOfTurnId } : {}),
	});
	publish(core);
	const message: Extract<WorkspaceChatClientMessage, { type: "send_turn" }> = {
		type: "send_turn",
		...(!core.conversationId && input.sideChatParentId
			? { sideChatParentId: input.sideChatParentId }
			: {}),
		clientTurnId,
		...(input.retryOfTurnId ? { retryOfTurnId: input.retryOfTurnId } : {}),
		...(input.continueOfTurnId
			? { continueOfTurnId: input.continueOfTurnId }
			: {}),
		...(input.resumeReadOfTurnId
			? { resumeReadOfTurnId: input.resumeReadOfTurnId }
			: {}),
		...(input.resumeWorkItemId
			? { resumeWorkItemId: input.resumeWorkItemId }
			: {}),
		conversationId: core.conversationId,
		...(!core.conversationId && input.newConversationId
			? { newConversationId: input.newConversationId }
			: {}),
		...(!core.conversationId && input.initialApprovalMode
			? { initialApprovalMode: input.initialApprovalMode }
			: {}),
		...(!core.conversationId && input.withoutMemory
			? { withoutMemory: true as const }
			: {}),
		text: input.text,
		tediId: input.tediId,
		...(input.answerer ? { answerer: input.answerer } : {}),
		...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
		...(input.modelId !== undefined &&
		runsOnOwnAi(
			input.modelId,
			core.state.models.find(({ id }) => id === input.modelId),
		)
			? { ownModel: true as const }
			: {}),
		...(input.reasoningEffort
			? { reasoningEffort: input.reasoningEffort }
			: {}),
		...(input.delivery ? { delivery: input.delivery } : {}),
		attachments: input.attachments,
		...(input.fromAppId ? { fromAppId: input.fromAppId } : {}),
		...(input.focus ? { focus: input.focus } : {}),
		...(input.backgroundTask ? { backgroundTask: input.backgroundTask } : {}),
		timeZone: osTimeZone() ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
	};
	if (input.alongside) core.alongside.add(clientTurnId);
	core.outbox.set(clientTurnId, message);
	keepWaitingSend(core.options.workspaceId, message);
	if (!send(core, message)) {
		core.state = {
			...core.state,
			lastError: {
				code: "not_connected",
				message:
					"Reconnecting to the workspace. Your message goes out as soon as it is back.",
			},
		};
		publish(core);
	}
	return clientTurnId;
}

export function cancelTurn(core: WorkspaceChatCore, turnId: string): void {
	const turn = core.snapshot.state.turns.find((item) => item.turnId === turnId);
	if (!turn) {
		send(core, { type: "cancel_turn", turnId });
		return;
	}
	const replyThroughSeq =
		core.stopping?.turnId === turnId
			? core.stopping.replyThroughSeq
			: (turn.replyDeltas?.at(-1)?.seq ?? 0);
	if (send(core, { type: "cancel_turn", turnId, replyThroughSeq })) {
		core.stopping = { turnId, reply: turn.reply, replyThroughSeq };
		publish(core);
	}
}

export function changeQueuedMessage(
	core: WorkspaceChatCore,
	change: Parameters<WorkspaceChatClient["changeQueuedMessage"]>[0],
): boolean {
	return (
		core.conversationId !== null &&
		send(core, {
			type: "change_queued_message",
			conversationId: core.conversationId,
			...change,
		})
	);
}

export function trackWork(
	core: WorkspaceChatCore,
	offerId: string,
	doneWhen: string,
	projectId?: string,
): boolean {
	return (
		core.conversationId !== null &&
		send(core, {
			type: "track_work",
			conversationId: core.conversationId,
			offerId,
			doneWhen,
			...(projectId ? { projectId } : {}),
		})
	);
}

export function forkConversation(
	core: WorkspaceChatCore,
	conversationId: string,
): Promise<string> {
	return new Promise((resolve, reject) => {
		const requestId = core.newId();
		core.historyRequests.set(requestId, { resolve, reject });
		if (send(core, { type: "fork_chat", conversationId, requestId })) return;
		core.historyRequests.delete(requestId);
		reject(new Error("The chat is not connected. Try again in a moment."));
	});
}

export function selectInvestigationOffer(
	core: WorkspaceChatCore,
	offerId: string,
): boolean {
	return (
		core.conversationId !== null &&
		send(core, {
			type: "select_investigation_offer",
			conversationId: core.conversationId,
			offerId,
		})
	);
}

export async function readStaged(
	core: WorkspaceChatCore,
	approvalId: string,
): Promise<StagedOutputPreview | null> {
	if (
		core.connection.phase !== "open" ||
		core.catchingUp ||
		!core.conversationId
	)
		return null;
	core.stagedRead?.finish(null);
	const requestId = core.newId();
	return new Promise((resolve) => {
		const timeout = core.setTimeoutFn(
			() => core.stagedRead?.finish(null),
			core.helloTimeoutMs,
		);
		core.stagedRead = {
			approvalId,
			requestId,
			finish(preview) {
				core.clearTimeoutFn(timeout);
				core.stagedRead = null;
				resolve(preview);
			},
		};
		if (!send(core, { type: "read_staged", approvalId, requestId }))
			core.stagedRead.finish(null);
	});
}

export function handleTurnAccepted(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "turn.accepted" }>,
): void {
	core.outbox.delete(message.clientTurnId);
	forgetWaitingSend(core.options.workspaceId, message.clientTurnId);
	if (
		core.conversationId === null &&
		core.state.pendingSend?.clientTurnId === message.clientTurnId
	) {
		core.conversationId = message.conversationId;
		core.state = applyWorkspaceChatEvents(
			{
				...core.state,
				conversationId: core.conversationId,
				approvalMode: null,
			},
			core.draftEvents,
		);
		notifyOutputChanges(core, core.draftEvents);
		core.draftEvents = [];
		core.replayCursor = null;
		core.catchingUp = true;
		send(core, {
			type: "subscribe",
			conversationId: core.conversationId,
			cursor: core.state.cursor,
		});
	}
	publish(core);
}

export function handleStagedOutput(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "staged.output" }>,
): void {
	if (
		core.stagedRead &&
		message.requestId === core.stagedRead.requestId &&
		message.approvalId === core.stagedRead.approvalId
	)
		core.stagedRead.finish(message.preview);
}

export function handleApprovalsDecided(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "approvals.decided" }>,
): void {
	const run = message.runId ? core.runs.get(message.runId) : undefined;
	if (message.runId) core.runs.delete(message.runId);
	const request = message.stopped
		? (run?.requests.find(
				(item) => item.approvalId === message.stopped?.approvalId,
			) ?? null)
		: (run?.requests[0] ?? null);
	const notice: ApprovalNotice | null = message.stopped
		? {
				kind: "stopped",
				decision: message.decision,
				total: message.total,
				done: message.done,
				request,
				reason: message.stopped.reason,
				...(message.stopped.error ? { error: message.stopped.error } : {}),
			}
		: message.total === 1 && message.alreadyDecided === 1
			? { kind: "already_decided", request }
			: null;
	const ownRun = core.state.approvalRun?.runId === message.runId;
	if (!ownRun && !notice) return;
	core.state = {
		...core.state,
		...(ownRun ? { approvalRun: null } : {}),
		...(notice ? { approvalNotice: notice } : {}),
	};
	publish(core);
}

export function handleServerError(
	core: WorkspaceChatCore,
	message: Extract<WorkspaceChatServerMessage, { type: "error" }>,
): void {
	let error = { code: message.code, message: message.message };
	// The refused model is gone, so the picker offers what is left.
	if (message.models) core.state = { ...core.state, models: message.models };
	if (message.requestId) {
		core.historyRequests
			.get(message.requestId)
			?.reject(new Error(error.message));
		core.historyRequests.delete(message.requestId);
		return;
	}
	if (message.clientTurnId) {
		const refused = core.outbox.get(message.clientTurnId);
		core.outbox.delete(message.clientTurnId);
		// Nobody would see why: the next page that opens asks again and says so.
		if (!core.leaving)
			forgetWaitingSend(core.options.workspaceId, message.clientTurnId);
		const restored = core.restored.delete(message.clientTurnId);
		if (restored && refused)
			error = {
				...error,
				message: `A message you sent earlier was not delivered: “${refused.text}” ${error.message}`,
			};
		if (core.alongside.delete(message.clientTurnId)) {
			core.state = {
				...core.state,
				lastError: {
					code: message.code,
					message: restored
						? error.message
						: `One of the chats did not start: ${message.message}`,
				},
			};
			publish(core);
			return;
		}
		if (
			messageAccepted(core.state, message.clientTurnId) ||
			(core.state.pendingSend &&
				core.state.pendingSend.clientTurnId !== message.clientTurnId)
		)
			return;
		core.state = markSendFailed(core.state, {
			...error,
			clientTurnId: message.clientTurnId,
		});
	} else {
		core.state = { ...core.state, lastError: error };
	}
	// An error that is not about a message may be the run's: the
	// object answers a run it could not carry out with an error, so
	// the tray must not keep showing one that will never finish.
	if (
		!message.clientTurnId &&
		message.code !== "queued_message_change_failed" &&
		core.state.approvalRun
	) {
		core.runs.delete(core.state.approvalRun.runId);
		core.state = { ...core.state, approvalRun: null };
	}
	publish(core);
}
