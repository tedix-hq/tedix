import {
	applyApprovalTurnEvent,
	foldWorkspaceApprovalEvent,
} from "./workspace-chat-approval-events";
import type {
	ConversationSummary,
	WorkspaceChatLedgerEvent,
} from "./workspace-chat-protocol";
import type {
	ChatConnectionRequest,
	ChatQueuedMessage,
	ChatTurn,
	WorkspaceChatState,
} from "./workspace-chat-state";
import { addReplyToUsage } from "./workspace-chat-usage";
import { chatCaption } from "./workspace-chat-caption";

/**
 * Pure fold of workspace-object events into the chat view model.
 *
 * One reducer serves the ledger replay, the live stream and the "load earlier"
 * page: every event carries a `seq`, folding is idempotent (a seq already seen
 * is ignored) and order-independent within a turn, so a socket drop followed
 * by a replay from the cursor converges on the same state.
 */

function newTurn(
	event: Extract<WorkspaceChatLedgerEvent, { type: "turn.started" }>,
): ChatTurn {
	return {
		turnId: event.turnId,
		conversationId: event.conversationId,
		startedAt: event.at,
		authorId: event.authorId,
		authorKind: event.authorKind,
		respondingTediId: event.respondingTediId ?? null,
		...(event.importedFrom ? { importedFrom: event.importedFrom } : {}),
		...(event.answererNote ? { answererNote: event.answererNote } : {}),
		...(event.handedFrom ? { handedFrom: event.handedFrom } : {}),
		...(event.runReport ? { runReport: event.runReport } : {}),
		...(event.commandReport ? { commandReport: event.commandReport } : {}),
		retryOfTurnId: event.retryOfTurnId,
		text: chatCaption(event),
		...(event.fromAppId ? { fromAppId: event.fromAppId } : {}),
		focus: event.focus,
		attachments: event.attachments,
		attachmentSeq: event.seq,
		reply: "",
		replyMessageId: null,
		replyDone: false,
		steps: [],
		approvals: [],
		status: "running",
		finishedAt: null,
		replyKey: `reply-${event.turnId}`,
	};
}

/** A turn referenced before its `turn.started` (out-of-order page edge). */
function placeholderTurn(
	turnId: string,
	conversationId: string,
	at: string,
): ChatTurn {
	return {
		turnId,
		conversationId,
		startedAt: at,
		authorId: "",
		authorKind: "person",
		text: "",
		reply: "",
		replyMessageId: null,
		replyDone: false,
		steps: [],
		approvals: [],
		status: "running",
		finishedAt: null,
		replyKey: `reply-${turnId}`,
	};
}

function upsertTurn(
	turns: ChatTurn[],
	turnId: string,
	make: () => ChatTurn,
	patch: (turn: ChatTurn) => ChatTurn,
): ChatTurn[] {
	const index = turns.findIndex((turn) => turn.turnId === turnId);
	if (index === -1) {
		const next = [...turns, patch(make())];
		next.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
		return next;
	}
	const next = turns.slice();
	next[index] = patch(turns[index]!);
	next.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
	return next;
}

/** Fold one ledger event. Returns the same state object when nothing changed. */
export function applyWorkspaceChatEvent(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	if (state.seen.has(event.seq)) return state;
	if (
		event.type === "assistant.done" &&
		event.usage &&
		state.usageCursor !== null &&
		event.seq > state.usageCursor
	)
		state = addReplyToUsage(
			state,
			event.conversationId,
			event.usage,
			event.seq,
		);
	if (event.type === "turn.started") {
		const previous = state.conversations.find(
			(row) => row.id === event.conversationId,
		);
		const conversation: ConversationSummary = {
			id: event.conversationId,
			title:
				previous?.title ??
				(chatCaption(event) || event.attachments?.[0]?.title || "")
					.replace(/\s+/g, " ")
					.slice(0, 80),
			updatedAt:
				previous && previous.updatedAt > event.at
					? previous.updatedAt
					: event.at,
			lastTurnAt:
				previous?.lastTurnAt && previous.lastTurnAt > event.at
					? previous.lastTurnAt
					: event.at,
			// An older history page must not revive a turn that already finished.
			running:
				previous?.running === true ||
				state.cursor === null ||
				event.seq > state.cursor,
			...(previous?.pendingApprovals
				? { pendingApprovals: previous.pendingApprovals }
				: {}),
			...(previous?.archivedAt ? { archivedAt: previous.archivedAt } : {}),
			...(previous?.pinnedAt ? { pinnedAt: previous.pinnedAt } : {}),
			...(previous?.startedBy ? { startedBy: previous.startedBy } : {}),
			...(previous?.usage ? { usage: previous.usage } : {}),
			// A handoff or an automatic reply has its own author, but keeps
			// the recipient the person was talking to.
			tediId:
				previous &&
				((previous.lastTurnAt && previous.lastTurnAt > event.at) ||
					event.handedFrom ||
					event.runReport ||
					event.commandReport ||
					event.fromAppId)
					? (previous.tediId ?? null)
					: event.handedFrom
						? event.handedFrom.tediId
						: (event.respondingTediId ?? null),
		};
		state = {
			...state,
			conversations: [
				...state.conversations.filter((row) => row.id !== conversation.id),
				conversation,
			].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
		};
	}
	if (event.type === "conversation.updated") {
		if (event.conversationId === state.conversationId)
			state.seen.add(event.seq);
		const previous = state.conversations.find(
			(conversation) => conversation.id === event.conversationId,
		);
		if (previous && previous.updatedAt > event.at)
			return withCursor(state, event);
		const archivedAt =
			event.archivedAt === undefined ? previous?.archivedAt : event.archivedAt;
		const pinnedAt =
			event.pinnedAt === undefined ? previous?.pinnedAt : event.pinnedAt;
		const conversation: ConversationSummary = {
			id: event.conversationId,
			title:
				event.title === undefined ? (previous?.title ?? null) : event.title,
			updatedAt: event.at,
			lastTurnAt: previous?.lastTurnAt ?? null,
			...(previous?.running ? { running: true } : {}),
			...(previous?.pendingApprovals
				? { pendingApprovals: previous.pendingApprovals }
				: {}),
			...(archivedAt ? { archivedAt } : {}),
			...(pinnedAt ? { pinnedAt } : {}),
			...(previous?.startedBy ? { startedBy: previous.startedBy } : {}),
			...(previous?.usage ? { usage: previous.usage } : {}),
			tediId:
				event.tediId === undefined ? (previous?.tediId ?? null) : event.tediId,
		};
		return {
			...state,
			cursor: Math.max(state.cursor ?? -1, event.seq),
			conversations: [
				...state.conversations.filter(
					(item) => item.id !== event.conversationId,
				),
				conversation,
			].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
		};
	}
	if (
		event.type === "turn.finished" ||
		(event.type === "turn.retrying" &&
			state.turns.some(
				(turn) => turn.turnId === event.turnId && turn.status === "running",
			))
	) {
		const finished = state.conversations.find(
			(row) => row.id === event.conversationId && row.running,
		);
		if (finished)
			state = {
				...state,
				conversations: state.conversations.map((row) =>
					row === finished ? { ...row, running: false } : row,
				),
			};
	}
	state = foldWorkspaceApprovalEvent(state, event);
	if (event.conversationId !== state.conversationId)
		return withCursor(state, event);

	const at = event.at;
	let turns = state.turns;
	let pendingSend = state.pendingSend;
	let queued = state.queued;
	let removedQueued = state.removedQueued;
	let returned = state.returned;
	const settled = (messageId: string) =>
		removedQueued.has(messageId) ||
		returned.some((message) => message.messageId === messageId) ||
		turns.some(
			(turn) =>
				turn.turnId === messageId ||
				turn.added?.some((message) => message.messageId === messageId),
		);
	const unqueue = (messageId: string) => {
		if (queued.some((message) => message.messageId === messageId))
			queued = queued.filter((message) => message.messageId !== messageId);
		if (pendingSend?.clientTurnId === messageId) pendingSend = null;
	};
	let { approvalDecisions, approvalExecutions } = state;
	const place = (turnId: string) => (patch: (turn: ChatTurn) => ChatTurn) =>
		upsertTurn(
			turns,
			turnId,
			() => placeholderTurn(turnId, event.conversationId, at),
			patch,
		);

	switch (event.type) {
		case "turn.started": {
			turns = upsertTurn(
				turns,
				event.turnId,
				() => newTurn(event),
				(turn) => ({
					...turn,
					startedAt: event.at,
					retryOfTurnId: event.retryOfTurnId,
					text: chatCaption(event),
					...(event.fromAppId ? { fromAppId: event.fromAppId } : {}),
					focus: event.focus,
					...(event.runReport ? { runReport: event.runReport } : {}),
					...(event.commandReport
						? { commandReport: event.commandReport }
						: {}),
					attachments: event.attachments,
					attachmentSeq: event.seq,
					authorId: event.authorId,
					authorKind: event.authorKind,
					respondingTediId: event.respondingTediId ?? null,
					...(event.importedFrom ? { importedFrom: event.importedFrom } : {}),
					...(event.answererNote ? { answererNote: event.answererNote } : {}),
					...(event.handedFrom ? { handedFrom: event.handedFrom } : {}),
				}),
			);
			// A message the working turn never read starts this turn instead.
			unqueue(event.turnId);
			break;
		}
		case "message.queued":
		case "message.queue_updated": {
			if (pendingSend?.clientTurnId === event.messageId) pendingSend = null;
			// An older history page must not bring back a message already settled.
			if (
				!settled(event.messageId) &&
				!queued.some(
					(message) =>
						message.messageId === event.messageId &&
						(message.queueSeq ?? -1) >= event.seq,
				)
			)
				queued = [
					...queued.filter((message) => message.messageId !== event.messageId),
					queuedMessage(event),
				].sort(
					(a, b) =>
						Number(!!b.next) - Number(!!a.next) || a.at.localeCompare(b.at),
				);
			break;
		}
		case "message.queue_removed":
			unqueue(event.messageId);
			removedQueued = new Set([...removedQueued, event.messageId]);
			break;
		case "message.read":
			unqueue(event.messageId);
			turns = place(event.turnId)((turn) =>
				turn.added?.some((message) => message.messageId === event.messageId)
					? turn
					: {
							...turn,
							added: [...(turn.added ?? []), queuedMessage(event)].sort(
								(a, b) => a.at.localeCompare(b.at),
							),
						},
			);
			break;
		case "message.returned":
			unqueue(event.messageId);
			if (!returned.some((message) => message.messageId === event.messageId))
				returned = [...returned, queuedMessage(event)];
			break;
		// A completed reply is authoritative even if a facet progress RPC arrives late.
		case "turn.usage":
			turns = place(event.turnId)((turn) =>
				!turn.replyDone && event.seq > (turn.usageSeq ?? -1)
					? { ...turn, usage: event.usage, usageSeq: event.seq }
					: turn,
			);
			break;
		case "turn.model":
			turns = place(event.turnId)((turn) =>
				!turn.replyDone && event.seq > (turn.modelSeq ?? -1)
					? { ...turn, model: event.model, modelSeq: event.seq }
					: turn,
			);
			break;
		case "assistant.delta":
			turns = place(event.turnId)((turn) => {
				if (event.seq > (turn.replyThroughSeq ?? Infinity)) return turn;
				if (
					turn.replyDone &&
					turn.replyDeltas === undefined &&
					turn.replyMessageId === event.messageId
				)
					return turn;
				const replyDeltas = [
					...(turn.replyDeltas ?? []),
					{ seq: event.seq, text: event.text },
				].sort((a, b) => a.seq - b.seq);
				return {
					...turn,
					replyDeltas,
					reply: replyDeltas.map((delta) => delta.text).join(""),
					replyMessageId: event.messageId,
					replyStartedAt:
						turn.replyStartedAt && turn.replyStartedAt <= event.at
							? turn.replyStartedAt
							: event.at,
				};
			});
			break;
		case "work.card":
			turns = place(event.turnId)((turn) => {
				const id = event.card.workItemId;
				if ((turn.workCards?.[id]?.seq ?? -1) >= event.seq) return turn;
				return {
					...turn,
					workCards: {
						...turn.workCards,
						[id]: { card: event.card, seq: event.seq },
					},
				};
			});
			break;
		case "work.offer":
			turns = place(event.turnId)((turn) => ({
				...turn,
				workOffers: { ...turn.workOffers, [event.offerId]: event.draft },
			}));
			break;
		case "reminder.posted":
		case "agent_run.ended":
			turns = place(event.turnId)((turn) => ({
				...turn,
				...(event.type === "agent_run.ended" && event.workItemId && event.title
					? { runReport: { workItemId: event.workItemId, title: event.title } }
					: {}),
				reply: event.text,
				replyMessageId: event.turnId,
				replyDone: true,
				plainNotice: true,
				status: "done",
				finishedAt: at,
			}));
			break;
		case "agent_run.question":
			turns = place(event.turnId)((turn) => ({
				...turn,
				agentRunAsk: {
					workItemId: event.workItemId,
					title: event.title,
					executor: event.executor,
				},
				replyDone: true,
				status: "done",
				finishedAt: at,
			}));
			break;
		case "assistant.done":
			turns = place(event.turnId)((turn) => ({
				...turn,
				reply: event.text,
				replyMessageId: event.messageId,
				replyDone: true,
				replyDeltas: undefined,
				...(event.usage ? { usage: event.usage, usageSeq: event.seq } : {}),
				...(event.model ? { model: event.model, modelSeq: event.seq } : {}),
			}));
			break;
		case "schedule.registered":
			turns = place(event.turnId)((turn) =>
				turn.schedules?.some(
					(run) =>
						run.gadgetId === event.gadgetId &&
						run.triggerId === event.triggerId,
				)
					? turn
					: {
							...turn,
							schedules: [
								...(turn.schedules ?? []),
								{
									gadgetId: event.gadgetId,
									triggerId: event.triggerId,
									name: event.name,
								},
							],
						},
			);
			break;
		case "view.shown":
			turns = place(event.turnId)((turn) =>
				turn.views?.some((view) => view.viewId === event.viewId)
					? turn
					: {
							...turn,
							views: [
								...(turn.views ?? []),
								{
									viewId: event.viewId,
									appSlug: event.appSlug,
									resourceUri: event.resourceUri,
									title: event.title,
									toolResult: event.toolResult,
								},
							],
						},
			);
			break;
		case "image.shown":
			turns = place(event.turnId)((turn) =>
				turn.images?.some((image) => image.imageId === event.imageId)
					? turn
					: {
							...turn,
							images: [
								...(turn.images ?? []),
								event.file
									? { imageId: event.imageId, file: event.file }
									: {
											imageId: event.imageId,
											mimeType: event.mimeType ?? "",
											data: event.data ?? "",
										},
							],
						},
			);
			break;
		case "move.proposed":
			turns = place(event.turnId)((turn) => ({
				...turn,
				moveProposals: [
					...(turn.moveProposals ?? []).filter(
						(proposal) => proposal.requestId !== event.requestId,
					),
					{
						requestId: event.requestId,
						conversationId: event.conversationId,
						targetWorkspaceId: event.targetWorkspaceId,
						reason: event.reason,
					},
				],
			}));
			break;
		case "connections.proposed":
			turns = place(event.turnId)((turn) => ({
				...turn,
				connectionProposals: [
					...(turn.connectionProposals ?? []).filter(
						(proposal) => proposal.requestId !== event.requestId,
					),
					{
						requestId: event.requestId,
						connections: event.connections,
						reason: event.reason,
					},
				],
			}));
			break;
		case "app_draft.staged": {
			const owner = turns.find((turn) =>
				turn.appDrafts?.some(
					(draft) => draft.proposalId === event.draft.proposalId,
				),
			);
			turns = place(owner?.turnId ?? event.turnId)((turn) => ({
				...turn,
				appDrafts: owner
					? turn.appDrafts?.map((draft) =>
							draft.proposalId === event.draft.proposalId &&
							draft.sequence <= event.draft.sequence
								? event.draft
								: draft,
						)
					: [...(turn.appDrafts ?? []), event.draft],
			}));
			break;
		}
		case "connection.requested":
			turns = place(event.turnId)((turn) => {
				const requests = turn.connectionRequests ?? [];
				const existing = requests.find(
					(request) => request.requestId === event.requestId,
				);
				if (existing && (!event.reconnect || existing.reconnect)) return turn;
				const request: ChatConnectionRequest = {
					requestId: event.requestId,
					resourceId: event.resourceId,
					resourceName: event.resourceName,
					providerId: event.providerId,
					service: event.service,
					connectionScope: event.connectionScope,
					reason: event.reason ?? existing?.reason,
					reconnect: event.reconnect,
					connectionInstanceId: event.connectionInstanceId,
				};
				return {
					...turn,
					connectionRequests: existing
						? requests.map((item) => (item === existing ? request : item))
						: [...requests, request],
				};
			});
			break;
		case "step.started":
			turns = place(event.turnId)((turn) =>
				turn.steps.some((step) => step.stepId === event.stepId)
					? {
							...turn,
							steps: turn.steps.map((step) =>
								step.stepId === event.stepId
									? {
											...step,
											label: event.label,
											kind: event.kind,
											tool: event.tool,
											input: event.input,
											startedAt: event.at,
										}
									: step,
							),
						}
					: {
							...turn,
							steps: [
								...turn.steps,
								{
									stepId: event.stepId,
									label: event.label,
									kind: event.kind,
									tool: event.tool,
									input: event.input,
									startedAt: event.at,
									finishedAt: null,
									status: "running",
								},
							],
						},
			);
			break;
		case "step.finished":
			turns = place(event.turnId)((turn) => {
				const exists = turn.steps.some((step) => step.stepId === event.stepId);
				const steps = exists
					? turn.steps.map((step) =>
							step.stepId === event.stepId
								? {
										...step,
										tool: event.tool ?? step.tool,
										finishedAt: event.at,
										status: event.status,
										summary: event.summary,
										durationMs: event.durationMs,
										error: event.error,
										detail: event.detail,
										result: event.result,
									}
								: step,
						)
					: [
							...turn.steps,
							{
								stepId: event.stepId,
								label: event.summary ?? "Step",
								kind: "tool" as const,
								tool: event.tool,
								startedAt: event.at,
								finishedAt: event.at,
								status: event.status,
								summary: event.summary,
								durationMs: event.durationMs,
								error: event.error,
								detail: event.detail,
								result: event.result,
							},
						];
				return { ...turn, steps };
			});
			break;
		case "conversation.summarized":
			turns = place(event.turnId)((turn) => ({
				...turn,
				summarizedEarlier: true,
			}));
			break;
		case "tedi_approval.requested":
		case "approval.requested":
		case "approval.decided":
		case "approval.restaged":
		case "approval.executed":
			({ turns, approvalDecisions, approvalExecutions } =
				applyApprovalTurnEvent(state, event, place));
			break;
		case "turn.runner":
			turns = place(event.turnId)((turn) => ({
				...turn,
				runner: { machine: event.machine, state: event.state },
			}));
			break;
		case "turn.retrying":
			turns = place(event.turnId)((turn) => ({
				...turn,
				status: "retrying",
				error: undefined,
				errorKind: undefined,
				finishedAt: null,
				reply: "",
				replyDeltas: undefined,
				replyDone: false,
			}));
			break;
		case "turn.finished":
			if (state.browserView?.turnId === event.turnId)
				state = { ...state, browserView: undefined };
			turns = place(event.turnId)((turn) => {
				const through = event.replyThroughSeq;
				const deltas =
					through === undefined
						? undefined
						: (turn.replyDeltas ?? []).filter((delta) => delta.seq <= through);
				return {
					...turn,
					...(deltas && {
						reply: deltas.map((delta) => delta.text).join(""),
						replyDeltas: deltas,
						replyThroughSeq: through,
					}),
					status: event.status,
					approvalUrl: event.approvalUrl,
					error: event.error,
					errorKind: event.errorKind,
					finishedAt: event.at,
					durationMs: event.durationMs,
					replyDone: true,
					steps: turn.steps.map((step) =>
						step.status === "running"
							? {
									...step,
									status: event.status === "done" ? "ok" : "error",
									finishedAt: event.at,
								}
							: step,
					),
				};
			});
			break;
	}

	state.seen.add(event.seq);
	return {
		...state,
		cursor: Math.max(state.cursor ?? -1, event.seq),
		lastEventAt: Math.max(state.lastEventAt ?? 0, Date.parse(event.at) || 0),
		turns,
		queued,
		removedQueued,
		returned,
		pendingSend,
		approvalDecisions,
		approvalExecutions,
	};
}

function queuedMessage(
	event: Extract<
		WorkspaceChatLedgerEvent,
		{
			type:
				| "message.queued"
				| "message.queue_updated"
				| "message.read"
				| "message.returned";
		}
	>,
): ChatQueuedMessage {
	return {
		messageId: event.messageId,
		turnId: event.turnId,
		text: chatCaption(event),
		at: event.type === "message.queue_updated" ? event.queuedAt : event.at,
		authorId: event.authorId,
		authorKind: event.authorKind,
		focus: event.focus,
		...(event.type === "message.queued" ||
		event.type === "message.queue_updated"
			? { queueSeq: event.seq }
			: {}),
		...(event.type === "message.queue_updated"
			? { next: event.next, ...(event.editing ? { editing: true } : {}) }
			: {}),
		...(event.attachments?.length
			? {
					attachments: event.attachments,
					attachmentSeq:
						event.type === "message.queue_updated"
							? event.queuedSeq
							: event.seq,
					conversationId: event.conversationId,
				}
			: {}),
	};
}

function withCursor(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	if (state.cursor !== null && event.seq <= state.cursor) return state;
	return { ...state, cursor: event.seq };
}

export function applyWorkspaceChatEvents(
	state: WorkspaceChatState,
	events: readonly WorkspaceChatLedgerEvent[],
): WorkspaceChatState {
	let next = state;
	for (const event of events) next = applyWorkspaceChatEvent(next, event);
	return next;
}
