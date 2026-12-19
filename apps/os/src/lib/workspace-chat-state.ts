import type { WorkspaceCommandRule } from "@tedix/api-contract/schemas/workspace-machine";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { ChatImportProvider } from "@tedix/api-contract/schemas/chat-import";
import type {
	ConversationWorkCard,
	TrackWorkDraft,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type { WorkspaceChatAttachment } from "@tedix/api-contract/schemas/workspace-files";
import type {
	ApprovalDecision,
	ApprovalModeState,
	ChatBrowserViewFrame,
	ConversationSummary,
	StepKind,
	TurnErrorKind,
	TurnStatus,
	TurnUsage,
	UsageTotals,
} from "./workspace-chat-protocol";
import type { WorkspaceChatStagedCard } from "./workspace-chat-staged";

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
	reviewExplanation?: string;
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
export type ChatToolImage =
	| { imageId: string; mimeType: string; data: string }
	| { imageId: string; file: { outputId: string; title: string } };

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
	importedFrom?: ChatImportProvider;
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
	commandReport?: true;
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

export function setHasEarlier(
	state: WorkspaceChatState,
	hasEarlier: boolean,
): WorkspaceChatState {
	if (state.hasEarlier === hasEarlier) return state;
	return { ...state, hasEarlier };
}
