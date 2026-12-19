import type { MemoryRevision } from "@tedix/agent-governance/types";
import type { AgentBrowserChatRuntime } from "@tedix/api-contract/schemas/agent-browser-chat";
import type { ChatImportConfirmInput } from "@tedix/api-contract/schemas/chat-import";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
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
import type { ChangeRecordQuery } from "./adapters";
import type { runWorkspaceRecoveryDrill } from "./workspace-recovery-drill";
import type { WorkspaceRecoveryDrillPhase } from "./workspace-recovery-scope";
import type { Message } from "@earendil-works/pi-ai";
import type { ConversationProjection } from "./conversation-projection";
import type { WorkspaceCurrentOutput } from "./app-output-read";
import type { WorkspaceSkillCollaborationRuntime } from "@tedix/db/queries/durable-sqlite/workspace-skill-collaboration";
import type {
	SkillCollaborationMoveAction,
	SkillCollaborationMoveReport,
	SkillCollaborationWorkspaceParity,
} from "./workspace-skill-collaboration-parity";
import type {
	OutputQuery,
	OutputQueryResult,
	OutputTransferResult,
	DocumentTransferRuntime,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { FeedOwnerReadout } from "./feed-owner-store";
import type { CalendarOwnerReadout } from "./calendar-owner-store";
import type { TenantStoreImportRow } from "@tedix/db/tenant-store/store";
import type { PersonalHomeRuntime } from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
import type {
	PersonChat,
	PersonChatsOwner,
	PersonChatsSnapshot,
} from "./person-chats";
import type { ChangeRecord } from "@tedix/agent-governance/types";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { ActorKind, TurnRequest, WorkspaceScope } from "./env";
import type {
	WorkspaceBrief,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import type { AgentRunReport } from "./run-report";
import type { ConversationSummary } from "./wire-control-frames";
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
	stopped?: { reason: "failed" | "decided_otherwise"; error?: string };
	/** An earlier request stopped the run before this one; it still waits. */
	left?: true;
}

/** The RPC surface other workers call; typed by hand so callers avoid deep stub inference. */
export interface WorkspaceRpc
	extends
		DocumentTransferRuntime,
		AgentBrowserChatRuntime,
		PersonalHomeRuntime {
	syncFeedOwnerStore(
		scope: WorkspaceScope,
	): Promise<FeedOwnerReadout | "disabled">;
	syncCalendarOwnerStore(
		scope: WorkspaceScope,
	): Promise<CalendarOwnerReadout | "disabled">;
	readKernelConversationProjection(
		scope: WorkspaceScope,
		input: {
			conversationId: string;
			userId: string;
			includePins: boolean;
			includePolicy?: boolean;
		},
	): Promise<ConversationProjection | "disabled" | null>;
	readOwnSchemaVersion(): {
		objectId: string;
		version: number;
		appliedAt: string | null;
		/** Finished replies older runtimes stored with zero usage and no cost. */
		zeroUsageReplies: number;
	};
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
	moveWorkspaceSkillCollaboration(
		scope: WorkspaceScope,
		action: SkillCollaborationMoveAction,
		operatorId: string,
	): Promise<SkillCollaborationMoveReport>;
	reportWorkspaceSkillCollaborationParity(
		scope: WorkspaceScope,
	): Promise<SkillCollaborationWorkspaceParity>;
	outputQuery<K extends OutputQuery["op"]>(
		scope: WorkspaceScope,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>>;
	readCurrentWorkspaceOutput(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<WorkspaceCurrentOutput | undefined>;
	seedLocalDemo(
		scope: WorkspaceScope,
		tables: Record<string, TenantStoreImportRow[]>,
	): Promise<{ seeded: boolean }>;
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
	listPersonSchedules(
		scope: WorkspaceScope,
		userId: string,
	): Promise<
		Array<{
			id: string;
			kind: "reminder" | "task";
			text: string;
			nextRunAt: string;
		}>
	>;
	cancelPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
	): Promise<{ removed: boolean }>;
	hasConversation(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<boolean>;
	importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	): Promise<boolean>;
	recordPersonChats(
		owner: PersonChatsOwner,
		snapshot: PersonChatsSnapshot,
	): Promise<boolean>;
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
	forgetPersonChatWorkspace(
		owner: PersonChatsOwner,
		workspaceId: string,
	): Promise<void>;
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
