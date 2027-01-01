import type { OwnPlanMiss } from "@tedix/api-contract/schemas/workspace-files";
import type { LocalDemoChats } from "./local-demo-chats";
import type {
	ChatGroups,
	ChatGroupsChange,
} from "@tedix/api-contract/schemas/chat-groups";
import type { SavedChatRead } from "@tedix/api-contract/schemas/chat-read";
import type {
	GuestChatRefusal,
	GuestChatRequest,
} from "@tedix/api-contract/schemas/os-guest-chat";
import type { GuestChatRead } from "./workspace-guest-chat";
import type { ParentChat } from "./workspace-side-chat";
import type { WorkspaceRuntimeRpc } from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";
import type {
	OsChatScheduleChange,
	PersonChatSchedule,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import type {
	ChangeRecord,
	MemoryRevision,
} from "@tedix/agent-governance/types";
import type { AgentBrowserChatRuntime } from "@tedix/api-contract/schemas/agent-browser-chat";
import type {
	ChatImportConfirmInput,
	ChatImportRefreshInput,
	ChatImportRefreshOutcome,
	SavedChatImport,
	ChatImportHomeCopy,
} from "@tedix/api-contract/schemas/chat-import";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkspaceChatApproval } from "@tedix/api-contract/schemas/workspace-unread";
import type { WorkspaceFileUndo } from "@tedix/api-contract/schemas/workspace-file-action";
import type {
	ConversationAddress,
	ConversationMetadata,
	ConversationMoveResult,
	ConversationTransfer,
	ConversationTransferRow,
	ConversationTransferTable,
} from "./conversation-transfer";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type { ChangeRecordQuery } from "./accountability-adapter";
import type { runWorkspaceRecoveryDrill } from "./workspace-recovery-drill";
import type { countWorkspaceSavedTurns } from "./workspace-saved-turns";
import type { WorkspaceRecoveryDrillPhase } from "./workspace-recovery-scope";
import type { Message } from "@earendil-works/pi-ai";
import type { WorkspaceSkillCollaborationRuntime } from "@tedix/db/queries/os-workspaces/skill-collaboration-rpc";
import type {
	OutputQuery,
	OutputQueryResult,
	OutputTransferResult,
	DocumentTransferRuntime,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { TenantStoreImportRow } from "@tedix/db/tenant-store/store";
import type {
	PersonChat,
	PersonChatEntry,
	PersonChatsOwner,
	PersonChatsSnapshot,
} from "./person-chats";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { ActorKind, TurnRequest, WorkspaceScope } from "./env";
import type {
	WorkspaceBrief,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import type {
	AgentRunReport,
	StartedAgentRun,
} from "@tedix/api-contract/schemas/agent-run-report";
import type {
	AskedChatMessage,
	AskedChatMessageResult,
	OpenPersonChat,
	PersonChatTurn,
	PersonChatTurnResult,
	PersonTaskTurn,
} from "@tedix/api-contract/schemas/person-chat-turns";
import type {
	ManagedChat,
	OrganizeChat,
	OrganizeChatResult,
} from "./workspace-chat-management";
import type { ConversationSummary } from "./wire-control-frames";
import type { TurnUsage } from "./wire-event-types";
import type { WireEvent } from "./wire-events";

/** Position in both activity streams; each half only moves forward. */
export interface MergedActivityCursor {
	actions: number;
	events: number;
}

export interface ActivityPageInput {
	afterSequence?: number;
	limit?: number;
	/** `merged` reads binding actions and workspace events as one ordered stream. */
	source?: "bindings" | "events" | "merged";
	/** Where a merged page resumes; absent means from the start. */
	cursor?: MergedActivityCursor;
}

export type TurnStatus =
	| "running"
	| "finished"
	| "failed"
	| "cancelled"
	| "waiting";

/** What one decision did to one waiting request. */
export interface ApprovalResult {
	applied: boolean;
	/** The turn that continues the conversation with the result. */
	turnId?: string;
	/**
	 * Someone else decided this request first. This decision changed nothing;
	 * `applied` says what the first one did.
	 */
	alreadyDecided?: true;
	/**
	 * The run stopped at this request and left the ones after it waiting:
	 * its change failed to apply, or someone decided it the other way.
	 */
	stopped?: {
		reason: "failed" | "unknown" | "decided_otherwise";
		error?: string;
	};
	/** An earlier request stopped the run before this one; it still waits. */
	left?: true;
}

/** The RPC surface other workers call; typed by hand so callers avoid deep stub inference. */
export interface WorkspaceRpc
	extends DocumentTransferRuntime, AgentBrowserChatRuntime {
	savedTurnCounts(after?: string): ReturnType<typeof countWorkspaceSavedTurns>;
	rehearseStorageRecovery(
		scope: WorkspaceScope,
		phase: WorkspaceRecoveryDrillPhase,
		agentId: string,
		drillId: string,
	): ReturnType<typeof runWorkspaceRecoveryDrill>;
	readGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		sha256: string,
	): Promise<string>;
	copyGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string,
	): Promise<{ executionId: string; sha256: string; bytes: number }>;
	deliverConversationWorkChanges(
		link: ConversationWorkLink,
	): Promise<"linked" | "more" | "gone">;
	reportAgentRun(
		scope: WorkspaceScope,
		report: AgentRunReport,
	): Promise<{ turnId: string } | null>;
	openStartedRun(
		scope: WorkspaceScope,
		started: StartedAgentRun,
	): Promise<{ conversationId: string }>;
	openPersonChat(
		scope: WorkspaceScope,
		input: OpenPersonChat,
	): Promise<{ conversationId: string }>;
	runPersonChatTurn(
		scope: WorkspaceScope,
		input: PersonChatTurn,
	): Promise<PersonChatTurnResult>;
	recordAskedMessage(
		scope: WorkspaceScope,
		input: AskedChatMessage,
	): Promise<AskedChatMessageResult>;
	startPersonTask(scope: WorkspaceScope, input: PersonTaskTurn): Promise<void>;
	transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	): Promise<OutputTransferResult>;
	completeOutputTransfer(
		scope: WorkspaceScope,
		outputId: string,
		transferId: string,
	): Promise<void>;
	replayActivity(
		scope: WorkspaceScope,
		input?: ActivityPageInput,
	): Promise<{
		published: number;
		lastSequence: number;
		cursor?: MergedActivityCursor;
	}>;
	reconcileActivity(
		scope: WorkspaceScope,
		input?: ActivityPageInput,
	): Promise<{
		checked: number;
		missing: string[];
		lastSequence: number;
		cursor?: MergedActivityCursor;
		coverage:
			| "recorded_binding_actions"
			| "recorded_workspace_events"
			| "recorded_activity";
	}>;

	refreshOutputProjection(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<void>;
	workspaceSkillCollaboration: WorkspaceSkillCollaborationRuntime["workspaceSkillCollaboration"];
	outputQuery<K extends OutputQuery["op"]>(
		scope: WorkspaceScope,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>>;
	seedLocalDemo(
		scope: WorkspaceScope,
		tables: Record<string, TenantStoreImportRow[]>,
		chats?: LocalDemoChats,
	): Promise<{ seeded: boolean; purged: boolean }>;
	sendTurn(
		scope: WorkspaceScope,
		input: TurnRequest,
	): Promise<{
		turnId: string;
		conversationId: string;
		seq: number;
		/** Held for the turn already working; `turnId` is that turn. */
		queued?: true;
	}>;
	cancelTurn(
		scope: WorkspaceScope,
		turnId: string,
		replyThroughSeq?: number,
	): Promise<boolean>;
	readEvents(
		scope: WorkspaceScope,
		input?: { conversationId?: string | null; after?: number; limit?: number },
	): Promise<WireEvent[]>;
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input?: { before?: number | null; limit?: number },
	): Promise<WireEvent[]>;
	listConversations(scope: WorkspaceScope): Promise<ConversationSummary[]>;
	personChatApprovals(
		scope: WorkspaceScope,
		userId: string,
	): Promise<WorkspaceChatApproval[]>;
	createPersonSchedule: WorkspaceRuntimeRpc["createPersonSchedule"];
	previewChatScheduleCost: WorkspaceRuntimeRpc["previewChatScheduleCost"];
	listPersonSchedules(
		scope: WorkspaceScope,
		userId: string,
		conversationId?: string,
		recentRunLimit?: number,
	): Promise<PersonChatSchedule[]>;
	changePersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
		change: OsChatScheduleChange,
	): Promise<{ updated: boolean }>;
	cancelPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
	): Promise<{ removed: boolean }>;
	listPersonManagedChats(
		scope: WorkspaceScope,
		userId: string,
		input: { archived?: boolean; after?: string },
	): Promise<ManagedChat[] | null>;
	personManagedChatIds(
		scope: WorkspaceScope,
		userId: string,
		ids: string[],
	): Promise<string[]>;
	organizePersonChat(
		scope: WorkspaceScope,
		userId: string,
		change: OrganizeChat,
	): Promise<OrganizeChatResult>;
	deletePersonChat(
		scope: WorkspaceScope,
		userId: string,
		chatId: string,
	): Promise<{ id: string } | { refused: string }>;
	conversationTitles(
		scope: WorkspaceScope,
		conversationIds: readonly string[],
	): Promise<
		{ id: string; title: string | null; taskLaunchTurnId?: string | null }[]
	>;
	ownPlanMisses(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<OwnPlanMiss | null>;
	hasConversation(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<boolean>;
	saveChatRead(
		scope: WorkspaceScope,
		userId: string,
		read: SavedChatRead,
	): Promise<boolean>;
	importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	): Promise<boolean | "already_imported" | "file_unavailable">;
	findChatImports(
		scope: WorkspaceScope,
		userId: string,
		threadId: string,
	): Promise<SavedChatImport[] | null>;
	listHomeChatCopies(
		scope: WorkspaceScope,
		userId: string,
	): Promise<ChatImportHomeCopy[] | null>;
	refreshChatImport(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportRefreshInput,
	): Promise<ChatImportRefreshOutcome>;
	recordPersonChats(
		owner: PersonChatsOwner,
		snapshot: PersonChatsSnapshot,
	): Promise<boolean>;
	personChatGroups(owner: PersonChatsOwner): Promise<ChatGroups>;
	changePersonChatGroups(
		owner: PersonChatsOwner,
		change: ChatGroupsChange,
	): Promise<ChatGroups>;
	renameGroupedChat(
		owner: PersonChatsOwner,
		from: string,
		to: string,
	): Promise<void>;
	personChatSequence(
		owner: PersonChatsOwner,
		workspaceId: string,
	): Promise<number>;
	rebuildPersonChats(
		scope: WorkspaceScope,
		previousUserIds?: string[],
	): Promise<void>;
	listPersonChats(
		owner: PersonChatsOwner,
		limit?: number,
	): Promise<PersonChat[]>;
	/** With `withoutListed`, also workspaces whose chats are all archived. */
	listPersonChatWorkspaces(
		owner: PersonChatsOwner,
		withoutListed?: boolean,
	): Promise<string[]>;
	/** Whether the person posted in a chat there, archived or not. */
	hasPersonChat(scope: WorkspaceScope, userId: string): Promise<boolean>;
	listPersonChatsBefore(
		scope: WorkspaceScope,
		userId: string,
		before: { at: string; id: string },
		limit: number,
	): Promise<PersonChatEntry[]>;
	forgetPersonChatWorkspace(
		owner: PersonChatsOwner,
		workspaceId: string,
	): Promise<void>;
	guestChatRefusal(
		scope: WorkspaceScope,
		conversationId: string,
		userId: string,
	): Promise<GuestChatRefusal | null>;
	readGuestChat(
		scope: WorkspaceScope,
		conversationId: string,
		sharerId: string,
	): Promise<GuestChatRead>;
	submitGuestChatMessage(
		scope: WorkspaceScope,
		conversationId: string,
		sharerId: string,
		text: string,
	): Promise<"held" | "full" | GuestChatRefusal>;
	guestChatRequests(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<GuestChatRequest[]>;
	takeGuestChatRequest(
		scope: WorkspaceScope,
		conversationId: string,
		requestId: string,
	): Promise<GuestChatRequest | null>;
	clearGuestChatRequests(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<void>;
	/** Its latest messages, or null for a person who cannot open the chat. */
	readParentChat(
		scope: WorkspaceScope,
		conversationId: string,
		userId: string,
	): Promise<ParentChat | null>;
	conversationRedirect(
		scope: WorkspaceScope,
		id: string,
	): Promise<ConversationAddress | null>;
	moveConversation(
		scope: WorkspaceScope,
		id: string,
		targetWorkspaceId: string,
	): Promise<ConversationMoveResult>;
	conversationImportCursor(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
	): Promise<number>;
	importConversationPage(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
		after: number,
		rows: ConversationTransferRow[],
	): Promise<number>;
	finishConversationImport(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		metadata: ConversationMetadata,
		compaction?: string,
	): Promise<void>;
	listConversationTurnIds(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<string[]>;
	readTurnOutcomes(
		scope: WorkspaceScope,
		turnIds: string[],
	): Promise<
		{
			turnId: string;
			conversationId: string;
			status: TurnStatus;
			replied: boolean;
		}[]
	>;
	readTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{
		turnId: string;
		conversationId: string;
		status: TurnStatus;
		text: string | null;
		error: string | null;
		startedAt: string;
		finishedAt: string | null;
		firstSeq: number | null;
		actorKind: ActorKind;
		model: string | null;
		usage: TurnUsage | null;
	} | null>;
	awaitTurn(
		scope: WorkspaceScope,
		turnId: string,
		timeoutMs: number,
	): Promise<{
		status: TurnStatus;
		conversationId: string;
		text?: string;
		error?: string;
		waitingForApproval?: true;
	}>;
	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport>;
	exportMemory(
		scope: WorkspaceScope,
	): Promise<{ bundle: string; keys: number; revisions: number }>;
	readBrief(scope: WorkspaceScope, userId?: string): Promise<WorkspaceBrief>;
	setMemoryMode(
		scope: WorkspaceScope,
		userId: string,
		mode: WorkspaceMemoryMode,
	): Promise<{ mode: WorkspaceMemoryMode } | null>;
	reviewBriefMemory(
		scope: WorkspaceScope,
		revisionId: string,
		decision: "approve" | "reject",
		userId: string,
	): Promise<{ reviewed: boolean }>;
	importMemoryRevisions(
		scope: WorkspaceScope,
		revisions: MemoryRevision[],
	): { conflict: string | null };
	readChangeRecords(
		scope: WorkspaceScope,
		query?: ChangeRecordQuery,
	): Promise<ChangeRecord[]>;
	recordUndoneChanges(
		scope: WorkspaceScope,
		input: { changeIds: string[]; turnId?: string },
	): Promise<{ recorded: boolean }>;
	readFileActionUndo(
		scope: WorkspaceScope,
		approvalId: string,
	): Promise<WorkspaceFileUndo | undefined>;

	readMessages(
		scope: WorkspaceScope,
		conversationId: string,
		limit?: number,
	): Promise<Message[]>;
	decideApproval(
		scope: WorkspaceScope,
		input: {
			approvalId: string;
			decision: "approve" | "deny";
			by: string;
			note?: string;
			likeThis?: boolean;
		},
	): Promise<ApprovalResult>;
	setApprovalMode(
		scope: WorkspaceScope,
		input: { conversationId: string; userId: string; mode: ApprovalMode },
	): Promise<{ mode: ApprovalMode; highest: ApprovalMode }>;
	decideApprovals(
		scope: WorkspaceScope,
		input: {
			approvalIds: string[];
			decision: "approve" | "deny";
			by: string;
			note?: string;
		},
	): Promise<ApprovalResult[]>;
	describe(scope: WorkspaceScope): Promise<{
		organizationId: string;
		workspaceId: string;
		createdAt: string;
		migrations: string[];
	}>;
	fetch(request: Request): Promise<Response>;
}
