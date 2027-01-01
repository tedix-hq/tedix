import type { ChatGroupsChange } from "@tedix/api-contract/schemas/chat-groups";
import type { SavedChatRead } from "@tedix/api-contract/schemas/chat-read";
import type {
	NewChatSchedule,
	OsChatScheduleChange,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import type { MemoryRevision } from "@tedix/agent-governance/types";
import type { AgentBrowserChatOperation } from "@tedix/api-contract/schemas/agent-browser-chat";
import type {
	ChatImportConfirmInput,
	ChatImportRefreshInput,
} from "@tedix/api-contract/schemas/chat-import";
import type {
	OsWorkspaceChangeRecordsQuery,
	OsWorkspaceChangeRecordsExport,
} from "@tedix/api-contract/schemas/os-workspace-change-records";
import type { ChangeRecordQuery } from "./accountability-adapter";
import type {
	SkillCollaborationOperation,
	SkillCollaborationQuery,
	SkillCollaborationResult,
} from "@tedix/db/queries/os-workspaces/skill-collaboration-rpc";
import type {
	DocumentTransfer,
	DocumentTransferPackage,
	OutputOperation,
	OutputQuery,
	OutputQueryResult,
} from "@tedix/db/queries/durable-sqlite/output-rpc";
import type { GuestBrowserTakeoverInput } from "@tedix/api-contract/schemas/tedi-guest-turn";
import type { MemoryOwnerScope } from "@tedix/api-contract/schemas/memory-graph";
import type { MemoryOwnerAccess } from "@tedix/db/tenant-store/memory-owner";
import type {
	MemoryOperation,
	MemoryQuery,
	MemoryQueryResult,
} from "@tedix/db/queries/memory-graph/tenant-rpc";
import type {
	OrganizationMemoryOwner,
	TediMemoryQuery,
} from "@tedix/db/queries/tedi-memory-store";
import type { WorkspaceRecoveryPhase } from "./workspace-recovery-scope";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type {
	AgentRunReport,
	StartedAgentRun,
} from "@tedix/api-contract/schemas/agent-run-report";
import type {
	AskedChatMessage,
	OpenPersonChat,
	PersonChatTurn,
	PersonTaskTurn,
} from "@tedix/api-contract/schemas/person-chat-turns";
import type { WorkspaceRuntimeRpc } from "@tedix/db/queries/durable-sqlite/workspace-runtime-rpc";
import type { TurnRequest, WorkspaceScope } from "./env";
import type { PersonChatsOwner } from "./person-chats";
import type { WorkspaceRpc } from "./workspace-rpc";
import { OrganizationServiceRpc } from "./organization-service-rpc";
import { fetchInternalWorkspace } from "./workspace-http";
import { outputQuery } from "./workspace-output-rpc";
import { rehearseStorageRecovery } from "./workspace-recovery-rpc";
import { tediStub } from "./tedi-stub";
import { personChatsStub, workspaceStub } from "./workspace-service-stubs";

/** Loaded with the first memory call: it brings the whole database schema. */
const memoryRpc = () => import("./workspace-memory-rpc");

export class InternalEntrypoint
	extends OrganizationServiceRpc
	implements WorkspaceRuntimeRpc
{
	/** Counts only; the operator supplies every page of the object inventory. */
	async savedTurnCounts(objectIds: string[], after?: string) {
		const { countSavedTurns } = await import("./workspace-saved-turns");
		return countSavedTurns(this.env, objectIds, after);
	}

	rehearseStorageRecovery(
		organizationId: string,
		agentId: string,
		drillId: string,
		phase: WorkspaceRecoveryPhase,
	) {
		return rehearseStorageRecovery(
			this.env,
			organizationId,
			agentId,
			drillId,
			phase,
		);
	}
	readGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		sha256: string,
	) {
		return workspaceStub(this.env, scope).readGadgetExecutionOutput(
			scope,
			executionId,
			sha256,
		);
	}
	copyGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string,
	) {
		return workspaceStub(this.env, scope).copyGadgetExecutionOutput(
			scope,
			executionId,
			output,
		);
	}
	async archiveDetachedGadgetExecutionOutput(
		scope: WorkspaceScope,
		executionId: string,
		output: string | null,
		sha256: string,
	) {
		const { archiveDetachedGadgetExecutionOutput } =
			await import("./gadget-execution-archive");
		return archiveDetachedGadgetExecutionOutput(
			this.env.R2_BUCKET,
			scope,
			executionId,
			output,
			sha256,
		);
	}
	prepareDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return workspaceStub(this.env, scope).prepareDocumentTransfer(
			scope,
			transfer,
		);
	}
	importDocumentTransfer(
		scope: WorkspaceScope,
		payload: DocumentTransferPackage,
	) {
		return workspaceStub(this.env, scope).importDocumentTransfer(
			scope,
			payload,
		);
	}
	confirmDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return workspaceStub(this.env, scope).confirmDocumentTransfer(
			scope,
			transfer,
		);
	}
	removeDocumentTransfer(scope: WorkspaceScope, transfer: DocumentTransfer) {
		return workspaceStub(this.env, scope).removeDocumentTransfer(
			scope,
			transfer,
		);
	}
	transferOutput(
		scope: WorkspaceScope,
		outputId: string,
		targetWorkspaceId: string,
	) {
		return workspaceStub(this.env, scope).transferOutput(
			scope,
			outputId,
			targetWorkspaceId,
		);
	}
	refreshOutputProjection(
		scope: WorkspaceScope,
		outputId: string,
	): Promise<void> {
		return workspaceStub(this.env, scope).refreshOutputProjection(
			scope,
			outputId,
		);
	}
	workspaceSkillCollaboration<K extends SkillCollaborationOperation>(
		scope: WorkspaceScope,
		query: SkillCollaborationQuery<K>,
	): Promise<SkillCollaborationResult<K>> {
		return workspaceStub(this.env, scope).workspaceSkillCollaboration<K>(
			scope,
			query,
		);
	}

	outputQuery<K extends OutputOperation>(
		scope: WorkspaceScope,
		query: OutputQuery<K>,
	): Promise<OutputQueryResult<K>> {
		return outputQuery(this.env, scope, query);
	}
	/** Storage port; the gateway retains operation and per-fact authorization. */
	async ownedMemory<K extends MemoryOperation>(
		owner: MemoryOwnerScope,
		access: MemoryOwnerAccess,
		query: MemoryQuery<K>,
	): Promise<MemoryQueryResult<K>> {
		return (await memoryRpc()).ownedMemory(this.env, owner, access, query);
	}

	/** Tedi memory port; the gateway authorizes the tedi before calling. */
	async ownedTediMemory(
		owner: OrganizationMemoryOwner,
		access: MemoryOwnerAccess,
		tediId: string,
		query: TediMemoryQuery,
	): Promise<unknown> {
		return (await memoryRpc()).ownedTediMemory(
			this.env,
			owner,
			access,
			tediId,
			query,
		);
	}

	/**
	 * Operator recovery for one organization's tedi memory: `abort` stops an
	 * unfinished import into its owner store, `restore` copies the rows back
	 * to the shared store and switches.
	 */
	async moveTediMemory(
		organizationId: string,
		action: "abort" | "restore",
		operatorId: string,
	) {
		return (await memoryRpc()).moveTediMemory(
			this.env,
			organizationId,
			action,
			operatorId,
		);
	}

	sendTurn(scope: WorkspaceScope, input: TurnRequest) {
		return workspaceStub(this.env, scope).sendTurn(scope, input);
	}
	agentBrowserChat(
		scope: WorkspaceScope,
		sessionId: string,
		operation: AgentBrowserChatOperation,
	) {
		return workspaceStub(this.env, scope).agentBrowserChat(
			scope,
			sessionId,
			operation,
		);
	}
	deliverConversationWorkChanges(link: ConversationWorkLink) {
		return workspaceStub(this.env, link).deliverConversationWorkChanges(link);
	}

	reportAgentRun(scope: WorkspaceScope, report: AgentRunReport) {
		return workspaceStub(this.env, scope).reportAgentRun(scope, report);
	}
	openStartedRun(scope: WorkspaceScope, started: StartedAgentRun) {
		return workspaceStub(this.env, scope).openStartedRun(scope, started);
	}
	openPersonChat(scope: WorkspaceScope, input: OpenPersonChat) {
		return workspaceStub(this.env, scope).openPersonChat(scope, input);
	}
	runPersonChatTurn(scope: WorkspaceScope, input: PersonChatTurn) {
		return workspaceStub(this.env, scope).runPersonChatTurn(scope, input);
	}
	organizePersonChat(
		scope: WorkspaceScope,
		userId: string,
		change: Parameters<WorkspaceRpc["organizePersonChat"]>[2],
	) {
		return workspaceStub(this.env, scope).organizePersonChat(
			scope,
			userId,
			change,
		);
	}
	deletePersonChat(scope: WorkspaceScope, userId: string, chatId: string) {
		return workspaceStub(this.env, scope).deletePersonChat(
			scope,
			userId,
			chatId,
		);
	}
	recordAskedMessage(scope: WorkspaceScope, input: AskedChatMessage) {
		return workspaceStub(this.env, scope).recordAskedMessage(scope, input);
	}
	startPersonTask(scope: WorkspaceScope, input: PersonTaskTurn) {
		return workspaceStub(this.env, scope).startPersonTask(scope, input);
	}
	cancelTurn(scope: WorkspaceScope, turnId: string) {
		return workspaceStub(this.env, scope).cancelTurn(scope, turnId);
	}
	readEvents(
		scope: WorkspaceScope,
		input?: { conversationId?: string | null; after?: number; limit?: number },
	) {
		return workspaceStub(this.env, scope).readEvents(scope, input);
	}
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input?: { before?: number | null; limit?: number },
	) {
		return workspaceStub(this.env, scope).readLedger(
			scope,
			conversationId,
			input,
		);
	}
	listConversations(scope: WorkspaceScope) {
		return workspaceStub(this.env, scope).listConversations(scope);
	}
	personChatApprovals(scope: WorkspaceScope, userId: string) {
		return workspaceStub(this.env, scope).personChatApprovals(scope, userId);
	}
	previewChatScheduleCost(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string,
	) {
		return workspaceStub(this.env, scope).previewChatScheduleCost(
			scope,
			userId,
			conversationId,
		);
	}
	createPersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		input: NewChatSchedule,
	) {
		return workspaceStub(this.env, scope).createPersonSchedule(
			scope,
			userId,
			input,
		);
	}
	listPersonSchedules(
		scope: WorkspaceScope,
		userId: string,
		conversationId?: string,
		recentRunLimit?: number,
	) {
		return workspaceStub(this.env, scope).listPersonSchedules(
			scope,
			userId,
			conversationId,
			recentRunLimit,
		);
	}
	cancelPersonSchedule(scope: WorkspaceScope, userId: string, id: string) {
		return workspaceStub(this.env, scope).cancelPersonSchedule(
			scope,
			userId,
			id,
		);
	}
	changePersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
		change: OsChatScheduleChange,
	) {
		return workspaceStub(this.env, scope).changePersonSchedule(
			scope,
			userId,
			id,
			change,
		);
	}
	rebuildPersonChats(scope: WorkspaceScope, previousUserIds?: string[]) {
		return workspaceStub(this.env, scope).rebuildPersonChats(
			scope,
			previousUserIds,
		);
	}
	/** One person's workspace chats for Home; the api checks access per workspace. */
	listPersonChats(owner: PersonChatsOwner, limit?: number) {
		return personChatsStub(this.env, owner).listPersonChats(owner, limit);
	}
	listPersonChatWorkspaces(owner: PersonChatsOwner, withoutListed?: boolean) {
		return personChatsStub(this.env, owner).listPersonChatWorkspaces(
			owner,
			withoutListed,
		);
	}
	hasPersonChat(scope: WorkspaceScope, userId: string) {
		return workspaceStub(this.env, scope).hasPersonChat(scope, userId);
	}
	listPersonChatsBefore(
		scope: WorkspaceScope,
		userId: string,
		before: { at: string; id: string },
		limit: number,
	) {
		return workspaceStub(this.env, scope).listPersonChatsBefore(
			scope,
			userId,
			before,
			limit,
		);
	}
	forgetPersonChatWorkspace(owner: PersonChatsOwner, workspaceId: string) {
		return personChatsStub(this.env, owner).forgetPersonChatWorkspace(
			owner,
			workspaceId,
		);
	}
	personChatGroups(owner: PersonChatsOwner) {
		return personChatsStub(this.env, owner).personChatGroups(owner);
	}
	changePersonChatGroups(owner: PersonChatsOwner, change: ChatGroupsChange) {
		return personChatsStub(this.env, owner).changePersonChatGroups(
			owner,
			change,
		);
	}
	guestChatRefusal(
		scope: WorkspaceScope,
		conversationId: string,
		userId: string,
	) {
		return workspaceStub(this.env, scope).guestChatRefusal(
			scope,
			conversationId,
			userId,
		);
	}
	readGuestChat(
		scope: WorkspaceScope,
		conversationId: string,
		sharerId: string,
	) {
		return workspaceStub(this.env, scope).readGuestChat(
			scope,
			conversationId,
			sharerId,
		);
	}
	submitGuestChatMessage(
		scope: WorkspaceScope,
		conversationId: string,
		sharerId: string,
		text: string,
	) {
		return workspaceStub(this.env, scope).submitGuestChatMessage(
			scope,
			conversationId,
			sharerId,
			text,
		);
	}
	guestChatRequests(scope: WorkspaceScope, conversationId: string) {
		return workspaceStub(this.env, scope).guestChatRequests(
			scope,
			conversationId,
		);
	}
	takeGuestChatRequest(
		scope: WorkspaceScope,
		conversationId: string,
		requestId: string,
	) {
		return workspaceStub(this.env, scope).takeGuestChatRequest(
			scope,
			conversationId,
			requestId,
		);
	}
	clearGuestChatRequests(scope: WorkspaceScope, conversationId: string) {
		return workspaceStub(this.env, scope).clearGuestChatRequests(
			scope,
			conversationId,
		);
	}
	ownPlanMisses(scope: WorkspaceScope, outputId: string) {
		return workspaceStub(this.env, scope).ownPlanMisses(scope, outputId);
	}
	hasConversation(scope: WorkspaceScope, conversationId: string) {
		return workspaceStub(this.env, scope).hasConversation(
			scope,
			conversationId,
		);
	}
	conversationTitles(
		scope: WorkspaceScope,
		conversationIds: readonly string[],
	) {
		return workspaceStub(this.env, scope).conversationTitles(
			scope,
			conversationIds,
		);
	}
	findChatImports(scope: WorkspaceScope, userId: string, threadId: string) {
		return workspaceStub(this.env, scope).findChatImports(
			scope,
			userId,
			threadId,
		);
	}
	listHomeChatCopies(scope: WorkspaceScope, userId: string) {
		return workspaceStub(this.env, scope).listHomeChatCopies(scope, userId);
	}
	refreshChatImport(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportRefreshInput,
	) {
		return workspaceStub(this.env, scope).refreshChatImport(
			scope,
			userId,
			input,
		);
	}
	saveChatRead(scope: WorkspaceScope, userId: string, read: SavedChatRead) {
		return workspaceStub(this.env, scope).saveChatRead(scope, userId, read);
	}
	importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	) {
		return workspaceStub(this.env, scope).importExternalConversation(
			scope,
			userId,
			input,
		);
	}
	conversationRedirect(scope: WorkspaceScope, conversationId: string) {
		return workspaceStub(this.env, scope).conversationRedirect(
			scope,
			conversationId,
		);
	}
	moveConversation(
		scope: WorkspaceScope,
		conversationId: string,
		targetWorkspaceId: string,
	) {
		return workspaceStub(this.env, scope).moveConversation(
			scope,
			conversationId,
			targetWorkspaceId,
		);
	}
	listConversationTurnIds(scope: WorkspaceScope, conversationId: string) {
		return workspaceStub(this.env, scope).listConversationTurnIds(
			scope,
			conversationId,
		);
	}
	readTurnOutcomes(scope: WorkspaceScope, turnIds: string[]) {
		return workspaceStub(this.env, scope).readTurnOutcomes(scope, turnIds);
	}

	readTurn(scope: WorkspaceScope, turnId: string) {
		return workspaceStub(this.env, scope).readTurn(scope, turnId);
	}
	awaitTurn(scope: WorkspaceScope, turnId: string, timeoutMs: number) {
		return workspaceStub(this.env, scope).awaitTurn(scope, turnId, timeoutMs);
	}
	exportMemory(scope: WorkspaceScope) {
		return workspaceStub(this.env, scope).exportMemory(scope);
	}
	readBrief(scope: WorkspaceScope, userId?: string) {
		return workspaceStub(this.env, scope).readBrief(scope, userId);
	}
	setMemoryMode(
		scope: WorkspaceScope,
		userId: string,
		mode: import("@tedix/api-contract/schemas/memory-revision").WorkspaceMemoryMode,
	) {
		return workspaceStub(this.env, scope).setMemoryMode(scope, userId, mode);
	}
	reviewBriefMemory(
		scope: WorkspaceScope,
		revisionId: string,
		decision: "approve" | "reject",
		userId: string,
	) {
		return workspaceStub(this.env, scope).reviewBriefMemory(
			scope,
			revisionId,
			decision,
			userId,
		);
	}
	async importMemoryRevisions(
		scope: WorkspaceScope,
		revisions: MemoryRevision[],
	) {
		return workspaceStub(this.env, scope).importMemoryRevisions(
			scope,
			revisions,
		);
	}
	exportChangeRecords(
		scope: WorkspaceScope,
		query: OsWorkspaceChangeRecordsQuery,
	): Promise<OsWorkspaceChangeRecordsExport> {
		return workspaceStub(this.env, scope).exportChangeRecords(scope, query);
	}
	readChangeRecords(scope: WorkspaceScope, query?: ChangeRecordQuery) {
		return workspaceStub(this.env, scope).readChangeRecords(scope, query);
	}
	readFileActionUndo(scope: WorkspaceScope, approvalId: string) {
		return workspaceStub(this.env, scope).readFileActionUndo(scope, approvalId);
	}
	recordUndoneChanges(
		scope: WorkspaceScope,
		input: { changeIds: string[]; turnId?: string },
	) {
		return workspaceStub(this.env, scope).recordUndoneChanges(scope, input);
	}

	readMessages(scope: WorkspaceScope, conversationId: string, limit?: number) {
		return workspaceStub(this.env, scope).readMessages(
			scope,
			conversationId,
			limit,
		);
	}
	decideApproval(
		scope: WorkspaceScope,
		input: {
			approvalId: string;
			decision: "approve" | "deny";
			by: string;
			note?: string;
			likeThis?: boolean;
		},
	) {
		return workspaceStub(this.env, scope).decideApproval(scope, input);
	}
	/**
	 * A browser handoff a workspace chat started, for the person taking over.
	 * The API authorizes that person; the answer can carry control links.
	 */
	readBrowserTakeover(
		isolateAgentId: string,
		input: GuestBrowserTakeoverInput,
	): Promise<unknown> {
		return tediStub(this.env, isolateAgentId).guestBrowserTakeover(input);
	}
	/** WebSocket subscribe and MCP: forwarded with the scope headers set by the caller. */
	override fetch(request: Request): Promise<Response> {
		return fetchInternalWorkspace(request, this.env);
	}
}
