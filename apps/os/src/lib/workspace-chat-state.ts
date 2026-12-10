import type { WorkspaceCommandRule } from "@tedix/api-contract/schemas/workspace-machine";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type {
	ConversationWorkCard,
	TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	ChatBrowserViewFrame,
	WorkspaceChatStagedCard,
} from "./workspace-chat-protocol";
import type { WorkspaceChatAttachment } from "@tedix/api-contract/schemas/workspace-files";
/**
 * Pure fold of workspace-object events into the chat view model.
 *
 * One reducer serves the ledger replay, the live stream and the "load earlier"
 * page: every event carries a `seq`, folding is idempotent (a seq already seen
 * is ignored) and order-independent within a turn, so a socket drop followed
 * by a replay from the cursor converges on the same state.
 */

import type {
	ApprovalDecision,
	ApprovalModeState,
	ConversationSummary,
	StepKind,
	TurnErrorKind,
	TurnStatus,
	TurnUsage,
	UsageTotals,
	WaitingApprovalSummary,
	WorkspaceChatLedgerEvent,
} from "./workspace-chat-protocol";

export type ChatStep = {
	stepId: string;
	label: string;
	kind: StepKind;
	tool?: string;
	input?: unknown;
	startedAt: string;
	finishedAt: string | null;
	status: "running" | "ok" | "error";
	summary?: string;
	durationMs?: number;
	/** What went wrong in plain words. */
	error?: string;
	/** The error as recorded; shown only behind the step's raw output. */
	detail?: string;
	/** The start of what the step returned, as text. */
	result?: string;
};

export type ChatApproval = {
	approvalId: string;
	stepId: string;
	title: string;
	reason: string;
	policy?: string;
	input?: unknown;
	requestedAt: string;
	target?: { id: string; title: string };
	/** Who asked: the person or tedi who sent the turn that proposed the change. */
	requester?: { id: string; kind: "person" | "tedi" };
	/** The tedi that applies the change, when a person addressed one. */
	actingTediId?: string;
	decision: ApprovalDecision | null;
	decidedBy?: string;
	decidedAt?: string;
	/** The change applied at once; it never waited for a person. */
	automatic?: boolean;
	/** "Approve all like this in this turn" may be offered. */
	approveAllInTurn?: boolean;
	canAlwaysAllowCommand?: boolean;
	/** Staged for this conversation: listed on its one review card. */
	staged?: WorkspaceChatStagedCard;
	/** A staged change nobody decided in time; nothing was applied. */
	expired?: boolean;
	/** Rejected because the staged change it built on was rejected. */
	dependsOnRejected?: boolean;
	execution?: {
		status: "applied" | "failed";
		error?: string;
		/** The file the write saved; revision 1 means it created the file. */
		output?: { outputId: string; revision: number };
		undoFileAction?: true;
		/** The app the write created. */
		app?: { appId: string; name: string };
	};
};

/** A picture an app step returned during the turn. */
export type ChatToolImage = { imageId: string; mimeType: string; data: string };

export type ChatView = {
	viewId: string;
	appSlug: string;
	resourceUri: string;
	title: string;
	toolResult: Record<string, unknown>;
};

/** An account the agent asked the person to connect for a workspace source. */
export type ChatConnectionRequest = {
	requestId: string;
	resourceId: string;
	resourceName: string;
	providerId: string;
	service: string;
	connectionScope: "personal" | "organization";
	reason?: string;
	reconnect?: true;
	connectionInstanceId?: string;
};

/** The agent's suggestion to move the chat; nothing has moved. */
export type ChatMoveProposal = {
	requestId: string;
	conversationId: string;
	targetWorkspaceId: string;
	reason: string;
};

/** A tedi's tool call waiting for a decision in Tedix's approvals. */
export type ChatTediApproval = {
	approvalId: string;
	tediId: string;
	tool: string;
	description: string;
	url: string | null;
};

/** A message sent while a turn was working. */
export type ChatQueuedMessage = {
	messageId: string;
	/** The working turn it was sent to, then the turn that read it. */
	turnId: string;
	text: string;
	at: string;
	authorId: string;
	authorKind: "person" | "tedi";
	queueSeq?: number;
	next?: boolean;
	editing?: boolean;
	attachments?: ChatTurn["attachments"];
	focus?: WorkspaceChatFocus;
	attachmentSeq?: number;
	conversationId?: string;
};

export type ChatTurn = {
	retryOfTurnId?: string;
	turnId: string;
	conversationId: string;
	/** Set while the turn is only known locally (sent, not yet accepted). */
	clientTurnId?: string;
	startedAt: string;
	authorId: string;
	authorKind: "person" | "tedi";
	/** The tedi that answers this turn; null when the workspace agent does. */
	respondingTediId?: string | null;
	/** Why the workspace agent answers instead of the default tedi. */
	answererNote?: string;
	/** The previous answerer handed this turn over; `text` is the one-line note. */
	handedFrom?: { tediId: string | null };
	/** The run this turn reports on; `text` is the one-line note. */
	runReport?: { workItemId: string; title: string };
	text: string;
	/** The workspace app the person asked from. */
	fromAppId?: string;
	focus?: WorkspaceChatFocus;
	attachments?: WorkspaceChatAttachment[];
	attachmentSeq?: number;
	/** Assistant prose so far; grows with every delta and settles on done. */
	reply: string;
	replyDeltas?: Array<{ seq: number; text: string }>;
	replyThroughSeq?: number;
	/** When the first word of the reply arrived. */
	replyStartedAt?: string;
	replyMessageId: string | null;
	plainNotice?: true;
	/** A run started here asks a question: its card, to answer it here. */
	agentRunAsk?: { workItemId: string; title: string; executor: string };
	workCards?: Record<string, { card: ConversationWorkCard; seq: number }>;
	workOffers?: Record<string, TrackWorkDraft>;
	replyDone: boolean;
	steps: ChatStep[];
	approvals: ChatApproval[];
	/** Messages sent while this turn worked that the agent read, oldest first. */
	added?: ChatQueuedMessage[];
	/** Live views the agent put in its answer, in the order shown. */
	views?: ChatView[];
	/** Pictures app steps returned in this turn, in the order they came. */
	images?: ChatToolImage[];
	schedules?: Array<{ gadgetId: string; triggerId: string; name: string }>;
	/** Accounts the agent asked for in this turn, one per source. */
	connectionRequests?: ChatConnectionRequest[];
	/** Workspaces the agent suggested moving this chat to, one per target. */
	moveProposals?: ChatMoveProposal[];
	connectionProposals?: Array<{
		requestId: string;
		connections: string[];
		reason: string;
	}>;
	appDrafts?: StagedAppDraft[];
	/** A tedi's tool calls this turn sent to Tedix's approvals. */
	tediApprovals?: ChatTediApproval[];
	/** Before this turn, earlier messages were summarised to fit the model. */
	summarizedEarlier?: boolean;
	status: "running" | "retrying" | TurnStatus;
	/** Tedix credits are off and the sender's own computer answers this turn. */
	runner?: { machine: string; state: "waiting" | "answering" };
	approvalUrl?: string;
	/** Why the reply stopped; plain text only when `errorKind` is set. */
	error?: string;
	errorKind?: TurnErrorKind;
	finishedAt: string | null;
	durationMs?: number;
	usage?: TurnUsage;
	usageSeq?: number;
	model?: string;
	modelSeq?: number;
	/**
	 * Stable key for the assistant row from first token to settled message, so
	 * React never remounts it (the reference runtime's `answerKey`).
	 */
	replyKey: string;
};

/** A request waiting for a person, with the conversation that asked. */
export type WaitingApproval = ChatApproval & { conversationId: string };

/** Several requests being decided one after another, in this order. */
export type ApprovalRun = {
	runId: string;
	decision: ApprovalDecision;
	requests: WaitingApproval[];
};

/** What the person is owed after a decision did not go as asked. */
export type ApprovalNotice =
	| {
			/** A run stopped part-way; the requests after `request` still wait. */
			kind: "stopped";
			decision: ApprovalDecision;
			total: number;
			/** How many this run decided itself before it stopped. */
			done: number;
			request: WaitingApproval | null;
			reason: "failed" | "decided_otherwise";
			error?: string;
	  }
	| {
			/** Someone else had already decided it, the same way. */
			kind: "already_decided";
			request: WaitingApproval | null;
	  }
	| {
			/** The connection dropped before the answer came back. */
			kind: "disconnected";
			decision: ApprovalDecision;
	  };

export type WorkspaceChatState = {
	/** Highest seq folded; the resubscribe cursor. */
	cursor: number | null;
	/** Wall-clock time of the newest event, live or replayed. Drives the timer. */
	lastEventAt: number | null;
	conversationId: string | null;
	turns: ChatTurn[];
	browserView?: ChatBrowserViewFrame;
	/**
	 * Every request in the workspace still waiting for a person, oldest
	 * first, whichever conversation asked.
	 */
	waiting: WaitingApproval[];
	/** Several requests this tab is deciding one after another. */
	approvalRun: ApprovalRun | null;
	approvalNotice: ApprovalNotice | null;
	conversations: ConversationSummary[];
	/** True once the object's hello has reported the workspace's conversations. */
	conversationsLoaded: boolean;
	models: Array<{ id: string; label: string }>;
	/** This person's approval mode here; null until the object says. */
	approvalMode: ApprovalModeState | null;
	commandRules: WorkspaceCommandRule[];
	/** The id the object writes this person's turns under; null until hello. */
	viewerId: string | null;
	/** Older events exist before the first turn shown. */
	hasEarlier: boolean;
	/** Messages sent to a working turn that the agent has not read yet. */
	queued: ChatQueuedMessage[];
	/** Keep older history pages from restoring removed messages. */
	removedQueued: ReadonlySet<string>;
	/**
	 * Messages Stop handed back unread. The tab that sent one, or pressed
	 * Stop, puts its text back into the composer.
	 */
	returned: ChatQueuedMessage[];
	/** A turn sent from this tab, not yet echoed by the object. */
	pendingSend: {
		retryOfTurnId?: string;
		clientTurnId: string;
		text: string;
		sentAt: number;
		focus?: WorkspaceChatFocus;
		/** The files attached, shown in the sending bubble until it is echoed. */
		files?: PendingChatFile[];
	} | null;
	lastError: { code: string; message: string; clientTurnId?: string } | null;
	/** Seqs already folded; shared between successive states, grows only. */
	seen: Set<number>;
	approvalDecisions: Record<
		string,
		{
			decision: ApprovalDecision;
			decidedBy: string;
			decidedAt: string;
			automatic?: boolean;
			expired?: boolean;
			dependsOnRejected?: boolean;
		}
	>;
	approvalExecutions: Record<string, NonNullable<ChatApproval["execution"]>>;
	/** The whole workspace's usage; `null` until a reply reports any. */
	usage: UsageTotals | null;
	/**
	 * The seq the usage totals already include. Only a later reply adds to
	 * them, so replay and history pages never count a reply twice.
	 */
	usageCursor: number | null;
};

export function initialWorkspaceChatState(
	conversationId: string | null,
): WorkspaceChatState {
	return {
		cursor: null,
		lastEventAt: null,
		conversationId,
		turns: [],
		waiting: [],
		approvalRun: null,
		approvalNotice: null,
		conversations: [],
		conversationsLoaded: false,
		models: [],
		approvalMode: null,
		commandRules: [],
		viewerId: null,
		hasEarlier: false,
		queued: [],
		removedQueued: new Set(),
		returned: [],
		pendingSend: null,
		lastError: null,
		seen: new Set(),
		approvalDecisions: {},
		approvalExecutions: {},
		usage: null,
		usageCursor: null,
	};
}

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
		...(event.answererNote ? { answererNote: event.answererNote } : {}),
		...(event.handedFrom ? { handedFrom: event.handedFrom } : {}),
		...(event.runReport ? { runReport: event.runReport } : {}),
		retryOfTurnId: event.retryOfTurnId,
		text: event.displayText ?? event.text,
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
				(event.displayText ?? event.text).replace(/\s+/g, " ").slice(0, 80),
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
	// The object's hello counted the waiting changes up to `usageCursor`;
	// only a later event moves a count, so a replay never counts one twice.
	if (
		(event.type === "approval.requested" ||
			event.type === "approval.decided") &&
		// A change that applies at once was never waiting.
		!event.automatic &&
		state.usageCursor !== null &&
		event.seq > state.usageCursor
	) {
		const change = event.type === "approval.requested" ? 1 : -1;
		state = {
			...state,
			conversations: state.conversations.map((row) =>
				row.id === event.conversationId
					? {
							...row,
							pendingApprovals: Math.max(
								0,
								(row.pendingApprovals ?? 0) + change,
							),
						}
					: row,
			),
		};
	}
	state = foldWaiting(state, event);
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
	let approvalDecisions = state.approvalDecisions;
	let approvalExecutions = state.approvalExecutions;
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
					text: event.displayText ?? event.text,
					...(event.fromAppId ? { fromAppId: event.fromAppId } : {}),
					focus: event.focus,
					...(event.runReport ? { runReport: event.runReport } : {}),
					attachments: event.attachments,
					attachmentSeq: event.seq,
					authorId: event.authorId,
					authorKind: event.authorKind,
					respondingTediId: event.respondingTediId ?? null,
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
								{
									imageId: event.imageId,
									mimeType: event.mimeType,
									data: event.data,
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
		case "tedi_approval.requested":
			turns = place(event.turnId)((turn) =>
				turn.tediApprovals?.some(
					(request) => request.approvalId === event.approvalId,
				)
					? turn
					: {
							...turn,
							tediApprovals: [
								...(turn.tediApprovals ?? []),
								{
									approvalId: event.approvalId,
									tediId: event.tediId,
									tool: event.tool,
									description: event.description,
									url: event.url,
								},
							],
						},
			);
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
		case "approval.requested":
			turns = place(event.turnId)((turn) =>
				turn.approvals.some(
					(approval) => approval.approvalId === event.approvalId,
				)
					? turn
					: {
							...turn,
							approvals: [
								...turn.approvals,
								{
									approvalId: event.approvalId,
									stepId: event.stepId,
									title: event.title,
									reason: event.reason,
									policy: event.policy,
									input: event.input,
									requestedAt: event.at,
									target: event.target,
									requester: event.requester,
									actingTediId: event.actingTediId,
									...(event.approveAllInTurn ? { approveAllInTurn: true } : {}),
									...(event.canAlwaysAllowCommand
										? { canAlwaysAllowCommand: true }
										: {}),
									...(event.staged ? { staged: event.staged } : {}),
									// A change that applies at once never waits for a person,
									// even before its decision arrives.
									...(event.automatic
										? { decision: "approve" as const, automatic: true }
										: { decision: null }),
									...approvalDecisions[event.approvalId],
									execution: approvalExecutions[event.approvalId],
								},
							],
						},
			);
			break;
		case "approval.decided":
			approvalDecisions = {
				...approvalDecisions,
				[event.approvalId]: {
					decision: event.decision,
					decidedBy: event.by,
					decidedAt: event.at,
					...(event.automatic ? { automatic: true } : {}),
					...(event.expired ? { expired: true } : {}),
					...(event.dependsOnRejected ? { dependsOnRejected: true } : {}),
				},
			};
			turns = turns.map((turn) => ({
				...turn,
				approvals: turn.approvals.map((approval) =>
					approval.approvalId === event.approvalId
						? {
								...approval,
								decision: event.decision,
								decidedBy: event.by,
								decidedAt: event.at,
								...(event.automatic ? { automatic: true } : {}),
								...(event.expired ? { expired: true } : {}),
								...(event.dependsOnRejected ? { dependsOnRejected: true } : {}),
							}
						: approval,
				),
			}));
			break;
		case "approval.restaged":
			turns = turns.map((turn) => ({
				...turn,
				approvals: turn.approvals.map((approval) =>
					approval.approvalId === event.approvalId
						? {
								...approval,
								title: event.title,
								input: event.input,
								staged: event.staged,
							}
						: approval,
				),
			}));
			break;
		case "approval.executed": {
			const execution = {
				status: event.status,
				error: event.error,
				...(event.output ? { output: event.output } : {}),
				...(event.undoFileAction ? { undoFileAction: true as const } : {}),
				...(event.app ? { app: event.app } : {}),
			};
			approvalExecutions = {
				...approvalExecutions,
				[event.approvalId]: execution,
			};
			turns = turns.map((turn) => ({
				...turn,
				approvals: turn.approvals.map((approval) =>
					approval.approvalId === event.approvalId
						? { ...approval, execution }
						: approval,
				),
			}));
			break;
		}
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
		text: event.displayText ?? event.text,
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

/** The object has a message sent from this tab: as a turn, queued, read or handed back. */
export function messageAccepted(
	state: Pick<
		WorkspaceChatState,
		"turns" | "queued" | "removedQueued" | "returned"
	>,
	messageId: string,
): boolean {
	return (
		state.removedQueued.has(messageId) ||
		state.queued.some((message) => message.messageId === messageId) ||
		state.returned.some((message) => message.messageId === messageId) ||
		state.turns.some(
			(turn) =>
				turn.turnId === messageId ||
				turn.added?.some((message) => message.messageId === messageId) === true,
		)
	);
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

/** A file attached to a message that is still being sent. */
export interface PendingChatFile {
	outputId: string;
	title: string;
	chatOnly?: true;
	localFile?: File;
	mimeType?: string;
}

export function markPendingSend(
	state: WorkspaceChatState,
	send: NonNullable<WorkspaceChatState["pendingSend"]>,
): WorkspaceChatState {
	return { ...state, pendingSend: send, lastError: null };
}

export function markSendFailed(
	state: WorkspaceChatState,
	error: { code: string; message: string; clientTurnId?: string },
): WorkspaceChatState {
	return { ...state, pendingSend: null, lastError: error };
}

/**
 * Keeps the workspace's waiting requests current. The object's hello lists
 * them up to `usageCursor`; only a later event adds one, so a replay or an
 * older history page never brings back a request that was already decided.
 */
function foldWaiting(
	state: WorkspaceChatState,
	event: WorkspaceChatLedgerEvent,
): WorkspaceChatState {
	if (event.type === "approval.decided") {
		return state.waiting.some((item) => item.approvalId === event.approvalId)
			? {
					...state,
					waiting: state.waiting.filter(
						(item) => item.approvalId !== event.approvalId,
					),
				}
			: state;
	}
	if (
		event.type !== "approval.requested" ||
		// A change that applies at once was never waiting.
		event.automatic ||
		(state.usageCursor !== null && event.seq <= state.usageCursor) ||
		state.approvalDecisions[event.approvalId] ||
		state.waiting.some((item) => item.approvalId === event.approvalId)
	)
		return state;
	return {
		...state,
		waiting: [
			...state.waiting,
			waitingApproval({
				approvalId: event.approvalId,
				conversationId: event.conversationId,
				turnId: event.turnId,
				stepId: event.stepId,
				title: event.title,
				reason: event.reason,
				policy: event.policy,
				input: event.input,
				target: event.target,
				requester: event.requester,
				actingTediId: event.actingTediId,
				at: event.at,
			}),
		],
	};
}

function waitingApproval(summary: WaitingApprovalSummary): WaitingApproval {
	return {
		approvalId: summary.approvalId,
		conversationId: summary.conversationId,
		stepId: summary.stepId,
		title: summary.title,
		reason: summary.reason,
		policy: summary.policy,
		input: summary.input,
		requestedAt: summary.at,
		target: summary.target,
		requester: summary.requester,
		actingTediId: summary.actingTediId,
		decision: null,
	};
}

/** The object's hello: everything waiting in the workspace right now. */
export function setWaitingApprovals(
	state: WorkspaceChatState,
	waiting: readonly WaitingApprovalSummary[],
): WorkspaceChatState {
	return { ...state, waiting: waiting.map(waitingApproval) };
}

export function setConversations(
	state: WorkspaceChatState,
	conversations: ConversationSummary[],
): WorkspaceChatState {
	return { ...state, conversations, conversationsLoaded: true };
}

/**
 * A conversation was deleted. A chat that had it open keeps nothing of it and
 * says so; `conversation_deleted` tells the pane to go back to the list.
 */
export function removeConversation(
	state: WorkspaceChatState,
	conversationId: string,
): WorkspaceChatState {
	const conversations = state.conversations.filter(
		(row) => row.id !== conversationId,
	);
	// Its requests went with it.
	const waiting = state.waiting.filter(
		(item) => item.conversationId !== conversationId,
	);
	if (state.conversationId !== conversationId)
		return { ...state, conversations, waiting };
	return {
		...state,
		conversations,
		waiting,
		turns: [],
		hasEarlier: false,
		pendingSend: null,
		lastError: {
			code: "conversation_deleted",
			message: "This conversation was deleted.",
		},
	};
}

/** Totals from the object's hello: everything up to and including `cursor`. */
export function setWorkspaceUsage(
	state: WorkspaceChatState,
	usage: UsageTotals | undefined,
	cursor: number,
): WorkspaceChatState {
	return { ...state, usage: usage ?? null, usageCursor: cursor };
}

/** Adds one finished reply to a running total; old zero receipts add nothing. */
export function addUsage(
	totals: UsageTotals | undefined | null,
	usage: TurnUsage,
): UsageTotals | null {
	const cost =
		usage.costUsd !== undefined && Number.isFinite(usage.costUsd)
			? usage.costUsd
			: undefined;
	if (cost === undefined && usage.inputTokens + usage.outputTokens === 0)
		return totals ?? null;
	const costUsd =
		cost === undefined ? totals?.costUsd : (totals?.costUsd ?? 0) + cost;
	const unpricedReplies =
		(totals?.unpricedReplies ?? 0) + (cost === undefined ? 1 : 0);
	return {
		inputTokens: (totals?.inputTokens ?? 0) + usage.inputTokens,
		outputTokens: (totals?.outputTokens ?? 0) + usage.outputTokens,
		...(costUsd === undefined ? {} : { costUsd }),
		...(unpricedReplies > 0 ? { unpricedReplies } : {}),
	};
}

function addReplyToUsage(
	state: WorkspaceChatState,
	conversationId: string,
	usage: TurnUsage,
	seq: number,
): WorkspaceChatState {
	return {
		...state,
		usageCursor: seq,
		usage: addUsage(state.usage, usage),
		conversations: state.conversations.map((row) => {
			if (row.id !== conversationId) return row;
			const next = addUsage(row.usage, usage);
			return next ? { ...row, usage: next } : row;
		}),
	};
}

/** Usage of the conversation in view, if any reply in it reported some. */
export function conversationUsage(
	state: Pick<WorkspaceChatState, "conversations" | "conversationId">,
): UsageTotals | null {
	if (state.conversationId === null) return null;
	return (
		state.conversations.find((row) => row.id === state.conversationId)?.usage ??
		null
	);
}

export function setHasEarlier(
	state: WorkspaceChatState,
	hasEarlier: boolean,
): WorkspaceChatState {
	if (state.hasEarlier === hasEarlier) return state;
	return { ...state, hasEarlier };
}

/** The newest turn still running, if any. */
export function activeTurn(state: WorkspaceChatState): ChatTurn | null {
	for (let index = state.turns.length - 1; index >= 0; index -= 1) {
		const turn = state.turns[index]!;
		if (turn.status === "running") return turn;
	}
	return null;
}

/**
 * Every request in the workspace still waiting for a decision, oldest first:
 * the open conversation's and the ones other conversations raised.
 */
export function waitingForDecision(
	state: WorkspaceChatState,
): WaitingApproval[] {
	return state.waiting;
}

/** The approval the object is waiting on, if any. */
export function pendingApproval(turn: ChatTurn | null): ChatApproval | null {
	if (!turn) return null;
	return turn.approvals.find((approval) => approval.decision === null) ?? null;
}

export function elapsedLabel(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	const rest = seconds % 60;
	return `${minutes}m ${rest.toString().padStart(2, "0")}s`;
}

/** What is known about a finished turn. Missing parts are left out. */
export function turnDetails(
	turn: Pick<ChatTurn, "durationMs">,
	modelLabel?: string | null,
): string[] {
	return [
		turn.durationMs !== undefined
			? `Took ${elapsedLabel(turn.durationMs)}`
			: null,
		modelLabel || null,
	].filter((part): part is string => Boolean(part));
}
