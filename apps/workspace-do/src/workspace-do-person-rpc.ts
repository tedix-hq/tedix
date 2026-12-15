import type {
	PersonalHomeOwner,
	PersonalHomeRows,
} from "@tedix/db/queries/durable-sqlite/personal-home-rpc";
import type { CalendarOwnerReadout } from "./calendar-owner-store";
import type {
	ConversationAddress,
	ConversationMetadata,
	ConversationMoveResult,
	ConversationTransfer,
	ConversationTransferRow,
	ConversationTransferTable,
} from "./conversation-transfer";
import type { ConversationProjection } from "./conversation-projection";
import type { WorkspaceScope } from "./env";
import type { FeedOwnerReadout } from "./feed-owner-store";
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

/** The object's person-chat, schedule, owner-store and conversation-move RPC methods. */
export abstract class WorkspaceDoPersonRpc extends WorkspaceDoOutputRpc {
	protected abstract override readonly svc: OutputRpcServices &
		Pick<
			WorkspaceServices,
			"chatSchedules" | "ownerStorePilots" | "personChats" | "moves"
		>;

	listPersonSchedules(scope: WorkspaceScope, userId: string) {
		return this.svc.chatSchedules.listPersonSchedules(scope, userId);
	}

	cancelPersonSchedule(scope: WorkspaceScope, userId: string, id: string) {
		return this.svc.chatSchedules.cancelPersonSchedule(scope, userId, id);
	}

	syncFeedOwnerStore(
		scope: WorkspaceScope,
	): Promise<FeedOwnerReadout | "disabled"> {
		return this.svc.ownerStorePilots.syncFeedOwnerStore(scope);
	}

	syncCalendarOwnerStore(
		scope: WorkspaceScope,
	): Promise<CalendarOwnerReadout | "disabled"> {
		return this.svc.ownerStorePilots.syncCalendarOwnerStore(scope);
	}

	readKernelConversationProjection(
		scope: WorkspaceScope,
		input: {
			conversationId: string;
			userId: string;
			includePins: boolean;
			includePolicy?: boolean;
		},
	): Promise<ConversationProjection | "disabled" | null> {
		return this.svc.ownerStorePilots.readKernelConversationProjection(
			scope,
			input,
		);
	}

	refreshPersonalHomePage<Kind extends keyof PersonalHomeRows>(
		owner: PersonalHomeOwner,
		kind: Kind,
		key: string,
		rows: PersonalHomeRows[Kind],
	): PersonalHomeRows[Kind] {
		return this.svc.personChats.refreshPersonalHomePage(owner, kind, key, rows);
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

	forgetPersonChatWorkspace(owner: PersonChatsOwner, workspaceId: string) {
		return this.svc.personChats.forgetPersonChatWorkspace(owner, workspaceId);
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
