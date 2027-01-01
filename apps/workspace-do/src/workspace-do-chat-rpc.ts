import type { SavedChatRead } from "@tedix/api-contract/schemas/chat-read";
import type { Message } from "@earendil-works/pi-ai";
import type {
	AgentBrowserChatOperation,
	AgentBrowserChatRuntime,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import type {
	ChatImportConfirmInput,
	ChatImportRefreshInput,
} from "@tedix/api-contract/schemas/chat-import";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import type { WorkspaceFileUndo } from "@tedix/api-contract/schemas/workspace-file-action";
import type { ConversationWorkLink } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { TurnRequest, WorkspaceScope } from "./env";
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
import type { ConversationSummary } from "./wire-control-frames";
import type { WireEvent } from "./wire-events";
import { WorkspaceDoApiBindings } from "./workspace-do-api-bindings";
import type { WorkspaceServices } from "./workspace-do-wiring";
import type { ApprovalResult } from "./workspace-rpc";
import type {
	ManagedChat,
	OrganizeChat,
	OrganizeChatResult,
} from "./workspace-chat-management";
import { type ParentChat, readParentChat } from "./workspace-side-chat";
import {
	clearGuestChatRequests,
	type GuestChatRead,
	guestChatRefusal,
	guestChatRequests,
	readGuestChat,
	submitGuestChatMessage,
	takeGuestChatRequest,
} from "./workspace-guest-chat";
import type { GuestChatRefusal } from "@tedix/api-contract/schemas/os-guest-chat";

/** Conversation and turn RPCs shared by the internal API and chat transport. */
export abstract class WorkspaceDoChatRpc extends WorkspaceDoApiBindings {
	protected abstract override readonly svc: WorkspaceServices;

	/**
	 * Start a turn. Returns at once; follow it through the event stream.
	 * While a turn is working in the conversation the message does not start
	 * a second one: it is queued for that turn, which reads it before its next
	 * model call. `turnId` is then the working turn and `queued` is set.
	 */
	async sendTurn(
		scope: WorkspaceScope,
		input: TurnRequest,
		displayText?: string,
	): Promise<{
		turnId: string;
		conversationId: string;
		seq: number;
		queued?: true;
	}> {
		return this.svc.turnIntake.sendTurn(scope, input, displayText);
	}

	async cancelTurn(
		scope: WorkspaceScope,
		turnId: string,
		replyThroughSeq?: number,
	): Promise<boolean> {
		return this.svc.alarm.cancelTurn(scope, turnId, replyThroughSeq);
	}

	/** Called by the Work change signal object for an exact, registered link. */
	deliverConversationWorkChanges(
		link: ConversationWorkLink,
	): Promise<"linked" | "more" | "gone"> {
		return this.svc.conversationWork.deliverConversationWorkChanges(link);
	}

	/** The API reports on a run started from a conversation here. */
	reportAgentRun(
		scope: WorkspaceScope,
		report: AgentRunReport,
	): Promise<{ turnId: string } | null> {
		return this.svc.runReports.reportAgentRun(scope, report);
	}

	/** The API shows a run it started for a person in a new chat here. */
	openStartedRun(
		scope: WorkspaceScope,
		started: StartedAgentRun,
	): Promise<{ conversationId: string }> {
		return this.svc.explicitTask.openStartedRun(scope, started);
	}

	/** The API opens a chat for a person who followed an event or set a goal. */
	openPersonChat(
		scope: WorkspaceScope,
		input: OpenPersonChat,
	): Promise<{ conversationId: string }> {
		return this.svc.personChatTurns.openPersonChat(scope, input);
	}

	/** The API runs a turn for the person who started a chat here. */
	runPersonChatTurn(
		scope: WorkspaceScope,
		input: PersonChatTurn,
	): Promise<PersonChatTurnResult> {
		return this.svc.personChatTurns.runPersonChatTurn(scope, input);
	}

	/** The API shows what a person asked outside their chats, and the replies. */
	recordAskedMessage(
		scope: WorkspaceScope,
		input: AskedChatMessage,
	): Promise<AskedChatMessageResult> {
		return this.svc.personChatTurns.recordAskedMessage(scope, input);
	}

	/** The Mac app starts a task in a chat of the person who gave it. */
	startPersonTask(scope: WorkspaceScope, input: PersonTaskTurn): Promise<void> {
		return this.svc.personChatTurns.startPersonTask(scope, input);
	}

	/** Live replay: events after a cursor, one conversation or the whole object. */
	readEvents(
		scope: WorkspaceScope,
		input: {
			conversationId?: string | null;
			after?: number;
			limit?: number;
		} = {},
	): WireEvent[] {
		return this.svc.turnReads.readEvents(scope, input);
	}

	/** History paging for one conversation: the newest events before a cursor. */
	readLedger(
		scope: WorkspaceScope,
		conversationId: string,
		input: { before?: number | null; limit?: number } = {},
	): WireEvent[] {
		return this.svc.turnReads.readLedger(scope, conversationId, input);
	}

	/** What a side chat in another workspace may know of a chat here. */
	readParentChat(
		scope: WorkspaceScope,
		conversationId: string,
		userId: string,
	): Promise<ParentChat | null> {
		this.bindScope(scope);
		return readParentChat(
			{ env: this.env, store: this.svc.store },
			scope,
			conversationId,
			userId,
		);
	}

	#guestChat() {
		return {
			env: this.env,
			store: this.svc.store,
			events: this.svc.events,
		};
	}

	guestChatRefusal(
		scope: WorkspaceScope,
		conversationId: string,
		userId: string,
	): Promise<GuestChatRefusal | null> {
		this.bindScope(scope);
		return guestChatRefusal(
			this.#guestChat(),
			scope,
			conversationId,
			userId,
			true,
		);
	}

	readGuestChat(
		scope: WorkspaceScope,
		conversationId: string,
		sharerId: string,
	): Promise<GuestChatRead> {
		this.bindScope(scope);
		return readGuestChat(this.#guestChat(), scope, conversationId, sharerId);
	}

	submitGuestChatMessage(
		scope: WorkspaceScope,
		conversationId: string,
		sharerId: string,
		text: string,
	) {
		this.bindScope(scope);
		return submitGuestChatMessage(
			this.#guestChat(),
			scope,
			conversationId,
			sharerId,
			text,
		);
	}

	guestChatRequests(scope: WorkspaceScope, conversationId: string) {
		this.bindScope(scope);
		return guestChatRequests(this.#guestChat(), conversationId);
	}

	takeGuestChatRequest(
		scope: WorkspaceScope,
		conversationId: string,
		requestId: string,
	) {
		this.bindScope(scope);
		return takeGuestChatRequest(this.#guestChat(), conversationId, requestId);
	}

	clearGuestChatRequests(scope: WorkspaceScope, conversationId: string) {
		this.bindScope(scope);
		clearGuestChatRequests(this.#guestChat(), conversationId);
	}

	listConversations(scope: WorkspaceScope): ConversationSummary[] {
		this.bindScope(scope);
		return this.svc.conversations.listConversations(
			this.svc.events.usageByConversation(),
		);
	}

	personChatApprovals(scope: WorkspaceScope, userId: string) {
		this.bindScope(scope);
		return this.svc.turnPlanning.personChatApprovals(userId);
	}

	/** What a reply on a person's own computer misses of a workspace file. */
	ownPlanMisses(scope: WorkspaceScope, outputId: string) {
		return this.svc.turnIntake.ownPlanMisses(scope, outputId);
	}

	hasConversation(scope: WorkspaceScope, conversationId: string): boolean {
		return this.svc.conversations.hasConversation(scope, conversationId);
	}

	conversationTitles(
		scope: WorkspaceScope,
		conversationIds: readonly string[],
	): { id: string; title: string | null }[] {
		return this.svc.conversations.conversationTitles(scope, conversationIds);
	}

	findChatImports(scope: WorkspaceScope, userId: string, threadId: string) {
		return this.svc.chatImports.findChatImports(scope, userId, threadId);
	}

	listHomeChatCopies(scope: WorkspaceScope, userId: string) {
		return this.svc.chatImports.listHomeChatCopies(scope, userId);
	}

	refreshChatImport(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportRefreshInput,
	) {
		return this.svc.chatImports.refreshChatImport(scope, userId, input);
	}

	saveChatRead(scope: WorkspaceScope, userId: string, read: SavedChatRead) {
		return this.svc.saveChatRead(scope, userId, read);
	}

	importExternalConversation(
		scope: WorkspaceScope,
		userId: string,
		input: ChatImportConfirmInput,
	) {
		return this.svc.chatImports.importExternalConversation(
			scope,
			userId,
			input,
		);
	}

	listConversationTurnIds(scope: WorkspaceScope, conversationId: string) {
		return this.svc.conversations.listConversationTurnIds(
			scope,
			conversationId,
		);
	}

	readTurnOutcomes(scope: WorkspaceScope, turnIds: string[]) {
		return this.svc.turnReads.readTurnOutcomes(scope, turnIds);
	}

	readTurn(scope: WorkspaceScope, turnId: string) {
		return this.svc.turnReads.readTurn(scope, turnId);
	}

	async agentBrowserChat(
		scope: WorkspaceScope,
		sessionId: string,
		operation: AgentBrowserChatOperation,
	): ReturnType<AgentBrowserChatRuntime["agentBrowserChat"]> {
		return this.svc.turnReads.agentBrowserChat(scope, sessionId, operation);
	}

	/** Resolve when the turn is no longer running, or after `timeoutMs`. */
	async awaitTurn(scope: WorkspaceScope, turnId: string, timeoutMs: number) {
		return this.svc.turnReads.awaitTurn(scope, turnId, timeoutMs);
	}

	/** The inverse of a successful chat file action, in this workspace only. */
	readFileActionUndo(
		scope: WorkspaceScope,
		approvalId: string,
	): WorkspaceFileUndo | undefined {
		this.bindScope(scope);
		return this.svc.store.get<WorkspaceFileUndo>(
			`file-action-undo:${approvalId}`,
		);
	}

	/** Keeps that changes of one reply were taken back, so each is offered once. */
	recordUndoneChanges(
		scope: WorkspaceScope,
		input: { changeIds: string[]; turnId?: string },
	): { recorded: boolean } {
		this.bindScope(scope);
		const [turn] = this.svc.store.exec<{
			turn_id: string;
			conversation_id: string;
		}>(
			`SELECT turn_id, conversation_id FROM turns WHERE turn_id =
			 coalesce(?, (SELECT turn_id FROM approvals WHERE approval_id = ?))`,
			input.turnId ?? null,
			input.changeIds[0],
		);
		if (!turn) return { recorded: false };
		for (const id of input.changeIds)
			this.svc.store.delete(`file-action-undo:${id}`);
		this.svc.events.append(turn.conversation_id, {
			type: "changes.undone",
			turnId: turn.turn_id,
			changeIds: input.changeIds,
		});
		return { recorded: true };
	}

	readMessages(
		scope: WorkspaceScope,
		conversationId: string,
		limit = 200,
	): Message[] {
		this.bindScope(scope);
		return this.svc.turnPlanning.history(conversationId, limit);
	}

	decideApproval(
		scope: WorkspaceScope,
		input: {
			approvalId: string;
			decision: "approve" | "deny";
			by: string;
			note?: string;
			/** Also approve what this turn asks for of the same kind, now and later. */
			likeThis?: boolean;
		},
	): Promise<ApprovalResult> {
		return this.svc.approvals.decideApproval(scope, input);
	}

	decideApprovals(
		scope: WorkspaceScope,
		input: {
			approvalIds: string[];
			decision: "approve" | "deny";
			by: string;
			note?: string;
			alwaysAllow?: true;
		},
	): Promise<ApprovalResult[]> {
		return this.svc.approvals.decideApprovals(scope, input);
	}

	/** Remembers a person's approval mode for one conversation. */
	setApprovalMode(
		scope: WorkspaceScope,
		input: { conversationId: string; userId: string; mode: ApprovalMode },
	) {
		return this.svc.policy.setApprovalMode(scope, input);
	}

	/** An agent of this person, in another of their workspaces, organizes chats here. */
	listPersonManagedChats(
		scope: WorkspaceScope,
		userId: string,
		input: { archived?: boolean; after?: string },
	): Promise<ManagedChat[] | null> {
		return this.svc.chatManagement.listPersonManagedChats(scope, userId, input);
	}

	personManagedChatIds(
		scope: WorkspaceScope,
		userId: string,
		ids: string[],
	): Promise<string[]> {
		return this.svc.chatManagement.personManagedChatIds(scope, userId, ids);
	}

	organizePersonChat(
		scope: WorkspaceScope,
		userId: string,
		change: OrganizeChat,
	): Promise<OrganizeChatResult> {
		return this.svc.chatManagement.organizePersonChat(scope, userId, change);
	}

	deletePersonChat(scope: WorkspaceScope, userId: string, chatId: string) {
		return this.svc.chatManagement.deletePersonChat(scope, userId, chatId);
	}

	renameConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; title: string },
	): void {
		this.svc.conversations.renameConversation(scope, input);
	}

	archiveConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; archived: boolean },
	): void {
		this.svc.conversations.archiveConversation(scope, input);
	}

	deleteConversation(scope: WorkspaceScope, conversationId: string): void {
		this.svc.conversations.deleteConversation(scope, conversationId);
	}

	override async fetch(request: Request): Promise<Response> {
		return this.svc.socket.fetch(request);
	}

	override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer) {
		return this.svc.socket.webSocketMessage(ws, message);
	}

	override webSocketClose(
		ws: WebSocket,
		code: number,
		_reason: string,
		wasClean: boolean,
	) {
		return this.svc.socket.webSocketClose(ws, code, _reason, wasClean);
	}

	override webSocketError(_ws: WebSocket, error: unknown) {
		return this.svc.socket.webSocketError(_ws, error);
	}
}
