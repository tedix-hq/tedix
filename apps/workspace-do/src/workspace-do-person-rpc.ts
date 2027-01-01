import type { ChatGroupsChange } from "@tedix/api-contract/schemas/chat-groups";
import type {
	NewChatSchedule,
	OsChatScheduleChange,
} from "@tedix/api-contract/schemas/os-workspace-schedules";
import type {
	ConversationAddress,
	ConversationMetadata,
	ConversationMoveResult,
	ConversationTransfer,
	ConversationTransferRow,
	ConversationTransferTable,
} from "./conversation-transfer";
import type { WorkspaceScope } from "./env";
import type {
	PersonChat,
	PersonChatsOwner,
	PersonChatsSnapshot,
} from "./person-chats";
import {
	WorkspaceDoOutputRpc,
	type OutputRpcServices,
} from "./workspace-do-output-rpc";
import type { WorkspaceServices } from "./workspace-do-wiring";

/** The object's person-chat, schedule and conversation-move RPC methods. */
export abstract class WorkspaceDoPersonRpc extends WorkspaceDoOutputRpc {
	protected abstract override readonly svc: OutputRpcServices &
		Pick<
			WorkspaceServices,
			"chatSchedules" | "personChats" | "moves" | "turnIntake"
		>;

	previewChatScheduleCost(
		scope: WorkspaceScope,
		userId: string,
		conversationId: string,
	) {
		return this.svc.turnIntake.previewChatScheduleCost(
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
		return this.svc.chatSchedules.createPersonSchedule(scope, userId, input);
	}

	listPersonSchedules(
		scope: WorkspaceScope,
		userId: string,
		conversationId?: string,
		recentRunLimit?: number,
	) {
		return this.svc.chatSchedules.listPersonSchedules(
			scope,
			userId,
			conversationId,
			recentRunLimit,
		);
	}

	cancelPersonSchedule(scope: WorkspaceScope, userId: string, id: string) {
		return this.svc.chatSchedules.cancelPersonSchedule(scope, userId, id);
	}

	changePersonSchedule(
		scope: WorkspaceScope,
		userId: string,
		id: string,
		change: OsChatScheduleChange,
	) {
		return this.svc.chatSchedules.changePersonSchedule(
			scope,
			userId,
			id,
			change,
		);
	}

	recordPersonChats(
		owner: PersonChatsOwner,
		snapshot: PersonChatsSnapshot,
	): boolean {
		return this.svc.personChats.recordPersonChats(owner, snapshot);
	}

	listPersonChats(owner: PersonChatsOwner, limit = 100): PersonChat[] {
		return this.svc.personChats.listPersonChats(owner, limit);
	}

	listPersonChatWorkspaces(
		owner: PersonChatsOwner,
		withoutListed = false,
	): string[] {
		return this.svc.personChats.listPersonChatWorkspaces(owner, withoutListed);
	}

	hasPersonChat(scope: WorkspaceScope, userId: string): boolean {
		return this.svc.personChats.hasPersonChat(scope, userId);
	}

	listPersonChatsBefore(
		scope: WorkspaceScope,
		userId: string,
		before: { at: string; id: string },
		limit: number,
	) {
		return this.svc.personChats.listPersonChatsBefore(
			scope,
			userId,
			before,
			limit,
		);
	}

	forgetPersonChatWorkspace(owner: PersonChatsOwner, workspaceId: string) {
		return this.svc.personChats.forgetPersonChatWorkspace(owner, workspaceId);
	}

	personChatGroups(owner: PersonChatsOwner) {
		return this.svc.personChats.personChatGroups(owner);
	}

	changePersonChatGroups(owner: PersonChatsOwner, change: ChatGroupsChange) {
		return this.svc.personChats.changePersonChatGroups(owner, change);
	}

	renameGroupedChat(owner: PersonChatsOwner, from: string, to: string) {
		return this.svc.personChats.renameGroupedChat(owner, from, to);
	}

	personChatSequence(owner: PersonChatsOwner, workspaceId: string): number {
		return this.svc.personChats.personChatSequence(owner, workspaceId);
	}

	rebuildPersonChats(
		scope: WorkspaceScope,
		previousUserIds: string[] = [],
	): Promise<void> {
		return this.svc.personChats.rebuildPersonChats(scope, previousUserIds);
	}

	conversationRedirect(
		scope: WorkspaceScope,
		id: string,
	): ConversationAddress | null {
		return this.svc.moves.conversationRedirect(scope, id);
	}

	moveConversation(
		scope: WorkspaceScope,
		id: string,
		targetWorkspaceId: string,
	): Promise<ConversationMoveResult> {
		return this.svc.moves.moveConversation(scope, id, targetWorkspaceId);
	}

	conversationImportCursor(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
	): number {
		return this.svc.moves.conversationImportCursor(scope, transfer, table);
	}

	importConversationPage(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		table: ConversationTransferTable,
		after: number,
		rows: ConversationTransferRow[],
	): number {
		return this.svc.moves.importConversationPage(
			scope,
			transfer,
			table,
			after,
			rows,
		);
	}

	finishConversationImport(
		scope: WorkspaceScope,
		transfer: ConversationTransfer,
		metadata: ConversationMetadata,
		compaction?: string,
	): void {
		return this.svc.moves.finishConversationImport(
			scope,
			transfer,
			metadata,
			compaction,
		);
	}
}
