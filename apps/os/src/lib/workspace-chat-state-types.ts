import type { RunChanges } from "@tedix/api-contract/utils/run-changes";
import type { WorkspaceChatPin } from "@tedix/api-contract/schemas/workspace-chat-pins";
import type { FolderChange } from "@tedix/api-contract/schemas/local-folder";
import type {
	ChatPart,
	ChatPartStatus,
} from "@tedix/api-contract/schemas/workspace-chat-part";
import type {
	ModelReasoningEffort,
	WorkspaceChatModelChoice,
} from "@tedix/api-contract/schemas/model-catalog";
import type { ChatQuestion } from "@tedix/api-contract/schemas/work-attempt-steps";
import type { WorkspaceChatPersonState } from "@tedix/api-contract/schemas/workspace-chat-state";
import type {
	WorkspaceChatGoal,
	WorkspaceChatGoalEnd,
} from "@tedix/api-contract/schemas/workspace-chat-commands";
import type { OwnKeyFallback } from "@tedix/api-contract/schemas/model-fallback";
import type { WorkspaceChatMemoryReceipt } from "@tedix/api-contract/schemas/memory-revision";
import type { WorkspaceCommandRule } from "@tedix/api-contract/schemas/workspace-machine";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type {
	ChatImportPartLink,
	ChatImportProvider,
	ChatImportSender,
} from "@tedix/api-contract/schemas/chat-import";
import type {
	ConversationWorkCard,
	TrackWorkDraft,
	WorkNoticeLink,
} from "@tedix/api-contract/schemas/workspace-work-chat";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type {
	WorkspaceChatChange,
	WorkspaceChatOutputChange,
} from "@tedix/api-contract/schemas/workspace-chat-change";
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
import type { WorkRunChange } from "./workspace-chat-run-updates";
import type { WorkspaceChatStagedCard } from "./workspace-chat-staged";

export type ChatStep = {
	/** It edited a change that still waits on the review card. */
	prepared?: boolean;
	stepId: string;
	/** Where in the ledger the step began; it sorts it among the reply's text. */
	seq?: number;
	label: string;
	kind: StepKind;
	tool?: string;
	/** The name of the one file the step reads or changes. */
	file?: string;
	input?: unknown;
	startedAt: string;
	finishedAt: string | null;
	status: "running" | "ok" | "error" | "unknown";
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
	decidedSeq?: number;
	/** The change applied at once; it never waited for a person. */
	automatic?: boolean;
	/** "Approve all like this in this turn" may be offered. */
	approveAllInTurn?: boolean;
	canAlwaysAllowCommand?: boolean;
	/** Staged for this conversation: listed on its one review card. */
	staged?: WorkspaceChatStagedCard;
	/** A staged change nobody decided in time; nothing was applied. */
	expired?: boolean;
	withdrawn?: boolean;
	/** Rejected because the staged change it built on was rejected. */
	dependsOnRejected?: boolean;
	execution?: {
		status: "applied" | "failed" | "unknown";
		error?: string;
		/** The file the write saved; revision 1 means it created the file. */
		output?: WorkspaceChatOutputChange;
		undoFileAction?: true;
		/** The file of the chosen folder the change saved. */
		folderChange?: FolderChange;
		/** The app the write created. */
		app?: { appId: string; name: string };
		change?: WorkspaceChatChange;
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
	resumeRead?: true;
	connectionInstanceId?: string;
};

/** The agent's suggestion to move the chat; nothing has moved. */
export type ChatMoveProposal = {
	requestId: string;
	conversationId: string;
	targetWorkspaceId: string;
	reason: string;
	/** Set when the chat to move is not the one that shows the card. */
	otherChat?: { id: string; title: string | null; workspaceId: string };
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
	/** It waits for the next turn. */
	delivery?: "queue";
	attachments?: ChatTurn["attachments"];
	focus?: WorkspaceChatFocus;
	attachmentSeq?: number;
	conversationId?: string;
};

export type ChatTurnPart = {
	part: ChatPart;
	status: ChatPartStatus;
	step?: string;
	seq: number;
};

export type ChatTurn = {
	/** A finished scheduled task run, compared with the last successful one. */
	runChanges?: RunChanges;
	/** It edited a change from an earlier turn that still waits on the review card. */
	restaged?: boolean;
	retryOfTurnId?: string;
	importedFrom?: ChatImportProvider;
	/** Another agent, not a person, sent this imported prompt. */
	importedSender?: ChatImportSender;
	/** On the first message of one part of a long imported conversation. */
	importPart?: ChatImportPartLink;
	/** On the last message of a part, when another part follows. */
	importNextPart?: { workspaceId: string; conversationId: string };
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
	/** Set when this report only says that a run stopped, expired or started. */
	workRunChanges?: WorkRunChange[];
	commandReport?: true;
	resumedWork?: true;
	text: string;
	goalClear?: true;
	/** The workspace app the person asked from. */
	fromAppId?: string;
	/** A coding agent signed in as the person sent this message. */
	askedByAgent?: true;
	focus?: WorkspaceChatFocus;
	attachments?: WorkspaceChatAttachment[];
	attachmentSeq?: number;
	/** Assistant prose so far; grows with every delta and settles on done. */
	reply: string;
	replyDeltas?: Array<{ seq: number; text: string }>;
	/** Every streamed piece, kept after done to show what came before a step. */
	written?: Array<{ seq: number; text: string }>;
	replyThroughSeq?: number;
	/** Cut-off attempts at the reply: text between the two events is dropped. */
	replyRestarts?: Array<{ afterSeq: number; seq: number }>;
	replyDoneSeq?: number;
	memoryReceipt?: WorkspaceChatMemoryReceipt;
	/** When the completed reply arrived. */
	replyCompletedAt?: string;
	replyMessageId: string | null;
	plainNotice?: true;
	commandSource?: string;
	/** The Work Item a plain notice links to. */
	noticeWorkItemId?: string;
	/** What else a plain notice links to, and the facts it keeps closed. */
	noticeLinks?: WorkNoticeLink[];
	noticeDetails?: string[];
	/** What the notice said when posted, once its reply says the current state. */
	earlierNotice?: string;
	/** A newer notice about the same Work follows further down. */
	supersededNotice?: true;
	/** What the agent asks in this reply; the next message is the answer. */
	question?: ChatQuestion;
	/** A run started here asks a question: its card, to answer it here. */
	agentRunAsk?: { workItemId: string; title: string; executor: string };
	workCards?: Record<string, { card: ConversationWorkCard; seq: number }>;
	/** Parts of this message that named tedis work on, by their own turn. */
	parts?: Record<string, ChatTurnPart>;
	workOffers?: Record<string, TrackWorkDraft>;
	/** A background investigation that did not start, and any read-only offer. */
	investigationBlock?: ChatInvestigationBlock;
	replyDone: boolean;
	steps: ChatStep[];
	approvals: ChatApproval[];
	/** Messages sent while this turn worked that the agent read, oldest first. */
	added?: ChatQueuedMessage[];
	/** The chat this one was forked from, on the reply it was forked at. */
	forkedFrom?: { conversationId: string; title: string };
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
	/** Changes of this reply a person took back. */
	undoneChanges?: string[];
	/** A tedi's tool calls this turn sent to Tedix's approvals. */
	tediApprovals?: ChatTediApproval[];
	/** Before this turn, earlier messages were summarised to fit the model. */
	summarizedEarlier?: boolean;
	/** `/clear` ran here: the agent no longer reads what is above. */
	cleared?: boolean;
	/** A goal ended on this turn. */
	goalEnd?: { ended: WorkspaceChatGoalEnd; reason?: string };
	status: "running" | "retrying" | "partial" | TurnStatus;
	/** Tedix credits are off and the sender's own computer answers this turn. */
	runner?: { machine: string; state: "waiting" | "answering" | "away" };
	/** The reply moved from the organization's own key to Tedix credits. */
	ownKeyFallback?: OwnKeyFallback;
	approvalUrl?: string;
	/** Why the reply stopped; plain text only when `errorKind` is set. */
	error?: string;
	errorKind?: TurnErrorKind;
	finishedAt: string | null;
	durationMs?: number;
	usage?: TurnUsage;
	usageSeq?: number;
	/** The model that answered, as its provider names it. */
	model?: string;
	modelSeq?: number;
	/** The model id the message asked for, as the picker lists it. */
	requestedModelId?: string;
	/** That model ran on the person's or organization's own AI. */
	ownModel?: true;
	reasoningEffort?: ModelReasoningEffort;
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
			reason: "failed" | "unknown" | "decided_otherwise";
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
	browserPresentation?: string;
	/** A predicted next message, for the reply that ends `turnId`. */
	nextMessage?: { conversationId: string; turnId: string; text: string };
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
	models: WorkspaceChatModelChoice[];
	/**
	 * The model last asked for in this conversation when it was opened. A long
	 * reply can leave that message outside the loaded history.
	 */
	conversationModel: { modelId: string; ownModel?: true } | null;
	/** This person's approval mode here; null until the object says. */
	approvalMode: ApprovalModeState | null;
	/** The goal the agent is working toward in this conversation. */
	goal?: WorkspaceChatGoal | null;
	/** The event `goal` came from. */
	goalSeq?: number;
	commandRules: WorkspaceCommandRule[];
	/** This conversation's pinned messages, newest first. */
	pins?: WorkspaceChatPin[];
	/** The reader's own snooze, settle and unread state, by conversation. */
	chatStates: WorkspaceChatPersonState[];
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
			decidedSeq: number;
			automatic?: boolean;
			expired?: boolean;
			withdrawn?: boolean;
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

/** A file attached to a message that is still being sent. */
export interface PendingChatFile {
	outputId: string;
	title: string;
	chatOnly?: true;
	localFile?: File;
	mimeType?: string;
}

export interface ChatInvestigationBlock {
	reason: string;
	offer?: { offerId: string; machine: string; workspace?: string };
	/** What choosing the offer did; absent until it was chosen. */
	selection?: { status: "started" | "refused"; message?: string };
}
