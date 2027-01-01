import type { OwnPlanMiss } from "@tedix/api-contract/schemas/workspace-files";
import type { SavedChatRead } from "@tedix/api-contract/schemas/chat-read";
/**
 * The calls the API makes on the workspace Worker's service binding. That
 * Worker's `InternalEntrypoint` implements this interface, so a changed method
 * fails its type check. Both Workers deploy separately: add a method there
 * before the API calls it, and remove it only after the API stopped.
 */

import type { MemoryRevision } from "@tedix/agent-governance/types";
import type { AgentBrowserChatRuntime } from "@tedix/api-contract/schemas/agent-browser-chat";
import type {
	AgentRunReport,
	StartedAgentRun,
} from "@tedix/api-contract/schemas/agent-run-report";
import type {
	ChatImportConfirmInput,
	ChatImportRefreshInput,
	ChatImportRefreshOutcome,
	ChatImportHomeCopy,
	SavedChatImport,
} from "@tedix/api-contract/schemas/chat-import";
import type {
	WorkspaceBrief,
	WorkspaceMemoryMode,
} from "@tedix/api-contract/schemas/memory-revision";
import type {
	OsWorkspaceChangeRecordsExport,
	OsWorkspaceChangeRecordsQuery,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type {
	ChatScheduleCostRoute,
	CreatePersonScheduleResult,
	NewChatSchedule,
	OsChatScheduleChange,
	PersonChatSchedule,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import type {
	GuestChatMessage,
	GuestChatRefusal,
	GuestChatRequest,
} from "@tedix/api-contract/schemas/os-guest-chat";
import type {
	AskedChatMessage,
	AskedChatMessageResult,
	OpenPersonChat,
	PersonChatTurn,
	PersonChatTurnResult,
	PersonTaskTurn,
} from "@tedix/api-contract/schemas/person-chat-turns";
import type { WorkspaceRecoveryDrillResult } from "@tedix/api-contract/schemas/os-workspaces";
import type { GuestBrowserTakeoverInput } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { WorkspaceFileUndo } from "@tedix/api-contract/schemas/workspace-file-action";
import type { WorkspaceChatApproval } from "@tedix/api-contract/schemas/workspace-unread";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type {
	BillingReadPage,
	BillingReadPosition,
} from "@tedix/api-contract/utils/billing-read-counts";
import type {
	ChatGroups,
	ChatGroupsChange,
} from "@tedix/api-contract/schemas/chat-groups";
import type { MemoryOwnerAccess } from "../../tenant-store/memory-owner";
import type { WorkspaceSkillCollaborationRuntime } from "../os-workspaces/skill-collaboration-rpc";
import type {
	OrganizationMemoryOwner,
	TediMemoryQuery,
} from "../tedi-memory-store";
import type {
	OrganizationLogRetentionRuntime,
	OrganizationLogRuntime,
} from "./organization-log-rpc";
import type { OrganizationMachineRuntime } from "./organization-machine-rpc";
import type {
	DocumentTransferRuntime,
	WorkspaceOutputRuntime,
} from "./output-rpc";

type WorkspaceScope = { organizationId: string; workspaceId: string };
type ChatAddress = { workspaceId: string; conversationId: string };

export interface PersonChatsOwner {
	organizationId: string;
	/** The sign-in id the workspace records a person's turns under. */
	userId: string;
}

type PersonChatRow = {
	workspaceId: string;
	conversationId: string;
	title: string | null;
	lastMessageAt: string;
	pinnedAt?: string;
	tediId?: string;
	settledAt?: string;
	snoozedUntil?: string;
	unreadAt?: string;
};

/** The per-person chat index (apps/workspace-do person-chats.ts). */
export interface PersonChatsRuntime {
	listPersonChats(
		owner: PersonChatsOwner,
		limit?: number,
	): Promise<PersonChatRow[]>;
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
	): Promise<Omit<PersonChatRow, "workspaceId">[]>;
	forgetPersonChatWorkspace(
		owner: PersonChatsOwner,
		workspaceId: string,
	): Promise<void>;
	/** The person's own groups in their chat list, across workspaces. */
	personChatGroups(owner: PersonChatsOwner): Promise<ChatGroups>;
	changePersonChatGroups(
		owner: PersonChatsOwner,
		change: ChatGroupsChange,
	): Promise<ChatGroups>;
}

/** The tedi memory port; the caller authorizes the tedi first. */
export interface TediMemoryRuntime {
	ownedTediMemory(
		owner: OrganizationMemoryOwner,
		access: MemoryOwnerAccess,
		tediId: string,
		query: TediMemoryQuery,
	): Promise<unknown>;
}

/** What a guest link reads of a chat; `refusal` says why it shows nothing. */
export type WorkspaceGuestChatRead =
	| { refusal: GuestChatRefusal }
	| {
			refusal: null;
			title: string;
			messages: GuestChatMessage[];
			working: boolean;
			pending: GuestChatRequest[];
	  };

interface WorkspaceChatRuntime {
	fetch(request: Request): Promise<Response>;
	guestChatRefusal(
		scope: WorkspaceScope,
		conversationId: string,
		userId: string,
	): Promise<GuestChatRefusal | null>;
	readGuestChat(
		scope: WorkspaceScope,
		conversationId: string,
		sharerId: string,
	): Promise<WorkspaceGuestChatRead>;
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
	ownPlanMisses(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<OwnPlanMiss | null>;
	hasConversation(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<boolean>;
	conversationTitles(
		scope: WorkspaceScope,
		conversationIds: readonly string[],
	): Promise<
		{ id: string; title: string | null; taskLaunchTurnId?: string | null }[]
	>;
	conversationRedirect(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<ChatAddress | null>;
	moveConversation(
		scope: WorkspaceScope,
		conversationId: string,
		targetWorkspaceId: string,
	): Promise<
		| { ok: true; destination: ChatAddress }
		| {
				ok: false;
				reason:
					| "missing"
					| "busy"
					| "different_destination"
					| "interrupted"
					| "private_memory";
		  }
	>;
	listConversationTurnIds(
		scope: WorkspaceScope,
		conversationId: string,
	): Promise<string[]>;
	/** How turns ended, without their text. Unknown turn IDs are left out. */
	readTurnOutcomes(
		scope: WorkspaceScope,
		turnIds: string[],
	): Promise<
		{
			turnId: string;
			conversationId: string;
			status: "running" | "finished" | "failed" | "cancelled" | "waiting";
			replied: boolean;
		}[]
	>;
	readTurn(
		scope: WorkspaceScope,
		turnId: string,
	): Promise<{
		turnId: string;
		conversationId: string;
		status: "running" | "finished" | "failed" | "cancelled" | "waiting";
		text: string | null;
		error: string | null;
		startedAt: string;
		finishedAt: string | null;
		actorKind: string;
		model: string | null;
		/** What the turn used; `costUsd` is absent when it has no price. */
		usage: {
			inputTokens: number;
			outputTokens: number;
			costUsd?: number;
		} | null;
	} | null>;
	/** Stored events; the reader checks the fields it uses. */
	readEvents(
		scope: WorkspaceScope,
		input?: { conversationId?: string | null; after?: number; limit?: number },
	): Promise<unknown[]>;
	/** The newest stored events of one chat, oldest first. */
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input?: { before?: number | null; limit?: number },
	): Promise<unknown[]>;
	/** Changes a chat with the person's own access; `refused` says why not. */
	organizePersonChat(
		scope: WorkspaceScope,
		userId: string,
		change:
			| { id: string; action: "rename"; title: string }
			| { id: string; action: "pin" | "unpin" | "archive" | "restore" },
	): Promise<{ id: string } | { refused: string }>;
	/** Deletes a chat for good; one that is already gone counts as deleted. */
	deletePersonChat(
		scope: WorkspaceScope,
		userId: string,
		chatId: string,
	): Promise<{ id: string } | { refused: string }>;
	personChatApprovals(
		scope: WorkspaceScope,
		userId: string,
	): Promise<WorkspaceChatApproval[]>;
	createPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		input: NewChatSchedule,
	): Promise<CreatePersonScheduleResult>;
	previewChatScheduleCost(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string,
	): Promise<ChatScheduleCostRoute | null>;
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
	reportAgentRun(
		scope: WorkspaceScope,
		report: AgentRunReport,
	): Promise<unknown>;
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
	cancelTurn(scope: WorkspaceScope, turnId: string): Promise<boolean>;
	deliverConversationWorkChanges(
		link: ConversationWorkLink,
	): Promise<"linked" | "more" | "gone">;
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
	readBrowserTakeover(
		isolateAgentId: string,
		input: GuestBrowserTakeoverInput,
	): Promise<unknown>;
}

interface WorkspaceRecordRuntime {
	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport>;
	recordUndoneChanges(
		scope: WorkspaceScope,
		input: { changeIds: string[]; turnId?: string },
	): Promise<{ recorded: boolean }>;
	readFileActionUndo(
		scope: WorkspaceScope,
		approvalId: string,
	): Promise<WorkspaceFileUndo | undefined>;
	exportMemory(
		scope: WorkspaceScope,
	): Promise<{ bundle: string; keys: number; revisions: number }>;
	importMemoryRevisions(
		scope: WorkspaceScope,
		revisions: MemoryRevision[],
	): Promise<{ conflict: string | null }>;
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
	archiveDetachedGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string | null,
		sha256: string,
	): Promise<string>;
	copyGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string,
	): Promise<{ executionId: string; sha256: string; bytes: number }>;
	readGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		sha256: string,
	): Promise<string>;
}

/** Operator reports and drills; they name stores, never read what is in them. */
interface WorkspaceOperatorRuntime {
	savedTurnCounts(
		objectIds: string[],
		after?: string,
	): Promise<{
		counts: {
			chats: number;
			savedTurns: number;
			unreadable: number;
			unreadableRunning: number;
			unavailable: number;
		};
		storesRead: number;
		storesUnavailable: number;
		next?: { objectId: string; after: string };
	}>;
	storedBillingReadCounts(
		store: "ORGANIZATION_INTERACTIONS" | "ORGANIZATION_LOG" | "WORKSPACE",
		objectIds: string[],
		from?: BillingReadPosition,
	): Promise<BillingReadPage>;
	rehearseStorageRecovery(
		organizationId: string,
		agentId: string,
		drillId: string,
		phase: "prepare" | "restore" | "verify",
	): Promise<WorkspaceRecoveryDrillResult>;
}

export interface WorkspaceRuntimeRpc
	extends
		AgentBrowserChatRuntime,
		DocumentTransferRuntime,
		OrganizationLogRetentionRuntime,
		OrganizationLogRuntime,
		OrganizationMachineRuntime,
		PersonChatsRuntime,
		TediMemoryRuntime,
		WorkspaceChatRuntime,
		WorkspaceOperatorRuntime,
		WorkspaceOutputRuntime,
		WorkspaceRecordRuntime,
		WorkspaceSkillCollaborationRuntime {}
