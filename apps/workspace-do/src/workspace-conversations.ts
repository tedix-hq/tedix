import { chatWithoutMemory } from "./chat-without-memory";
import { nextMessageKey } from "./workspace-next-message";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import { listChatStates, setChatState } from "./chat-states";
import { withWorkspaceCoreStore } from "./core-store";
import { turnFailureReason } from "./turn-failure";
import { coreDb } from "@tedix/db/core-store/scope";
import { withdrawEndedChatApprovals } from "@tedix/db/queries/owner-tool-approvals/pending";
import type { ConversationAddress } from "./conversation-transfer";
import type { WorkspaceScope } from "./env";
import { type SqlEventLedger, sumUsageTotals } from "./event-ledger";
import { workspaceLog } from "./log";
import { conversationParticipants } from "./person-chats";
import {
	type WorkspaceSession,
	workspaceSessionAllowed,
} from "./session-access";
import { WEB_SCHEMA } from "./web";
import type { WireControlFrame } from "./wire-control-frames";
import type { WireEvent } from "./wire-events";
import type { TurnRow } from "./workspace-chat-rows";
import {
	createWorkspaceConversationHelpers,
	firstMessageTitle,
	type WorkspaceConversationHelperHost,
} from "./workspace-conversation-helpers";
import { deleteWorkspacePiFacet } from "./workspace-pi-alarm";
import {
	forgetDecidedCalls,
	forgetTediApprovals,
} from "./workspace-tedi-approval-answers";
import {
	canReadPrivateMemoryChat,
	privateMemoryKey,
	privateMemoryViewer,
} from "./workspace-private-memory";

/**
 * Withdraw the approval requests this chat, or one of its stopped replies,
 * left in Tedix's approvals, so nobody is asked for them any more.
 */
export function withdrawChatApprovals(
	host: Pick<WorkspaceConversationHelperHost, "ctx" | "env"> & {
		readonly events: Pick<SqlEventLedger, "tediApprovalIds">;
	},
	organizationId: string,
	conversationId: string,
	turnId?: string,
): void {
	const ids = host.events.tediApprovalIds(conversationId, turnId);
	if (ids.length === 0) return;
	host.ctx.waitUntil(
		withWorkspaceCoreStore(host.env, host.ctx, () =>
			withdrawEndedChatApprovals(coreDb(host.env), {
				organizationId,
				ids,
				conversationId,
			}),
		).catch((error: unknown) =>
			workspaceLog.warn("Could not withdraw a chat's approval requests", {
				event: "workspace.approval_withdrawal_failed",
				reason: turnFailureReason(error),
			}),
		),
	);
}

interface Host extends WorkspaceConversationHelperHost {
	runningTurnIn(conversationId: string): TurnRow | undefined;
	/** Run after the socket frames already on their way. */
	afterPushes(work: () => Promise<void>): void;
}

/** A workspace's conversation list and each conversation's name, pin, archive and deletion. */
export function createWorkspaceConversations(host: Host) {
	const {
		listConversations,
		hasConversation,
		conversationTitles,
		listConversationTurnIds,
		conversationRecipientTurn,
		conversationTurnSentBy,
		conversationTediId,
		conversationModel,
		setTitle,
		nameConversation,
		regenerateTitle,
	} = createWorkspaceConversationHelpers(host, announceConversation);

	function assertConversationWritable(conversationId: string) {
		if (host.store.get(`conversation-transfer:${conversationId}`))
			throw new Error("This conversation is being moved");
	}

	function conversationRow(conversationId: string) {
		assertConversationWritable(conversationId);
		const [row] = host.store.exec<{
			archived_at: string | null;
			pinned_at: string | null;
		}>(
			"SELECT archived_at, pinned_at FROM conversations WHERE id = ?",
			String(conversationId),
		);
		if (!row) throw new Error("Unknown conversation");
		return row;
	}

	function ensureConversation(
		conversationId: string | null,
		firstText: string,
		now: string,
		tediId: string | null = null,
		newId?: string,
		sideChatParentId?: string,
		startWithoutMemory = false,
	): string {
		if (conversationId) {
			const [row] = host.store.exec<{ id: string }>(
				"SELECT id FROM conversations WHERE id = ?",
				conversationId,
			);
			if (!row) throw new Error("Unknown conversation");
			host.store.run(
				"UPDATE conversations SET updated_at = ?, last_turn_at = ? WHERE id = ?",
				now,
				now,
				conversationId,
			);
			return conversationId;
		}
		const id = newId ?? crypto.randomUUID();
		const title = firstMessageTitle(firstText);
		// A side chat, and a part another tedi takes, read their parent's text.
		const parent = /^ws:[^:\s]+:(\S+)$/.exec(sideChatParentId ?? "")?.[1];
		const withoutMemory =
			startWithoutMemory ||
			(parent !== undefined && chatWithoutMemory(host.store, parent));
		host.store.run(
			"INSERT INTO conversations (id, title, created_at, updated_at, last_turn_at, without_memory) VALUES (?, ?, ?, ?, ?, ?)",
			id,
			title,
			now,
			now,
			now,
			withoutMemory ? 1 : null,
		);
		const created = host.events.append(id, {
			...(sideChatParentId ? { sideChatParentId } : {}),
			...(withoutMemory ? { withoutMemory: true as const } : {}),
			type: "conversation.updated",
			conversationId: id,
			title,
			tediId,
		});
		if (sideChatParentId) announceConversation(created);
		return id;
	}

	/**
	 * A conversation update is a ledger event, and the ledger sends an event
	 * only to the chats that follow its conversation. This sends it to the
	 * chats that follow another one, so every open list changes.
	 */
	function announceConversation(event: WireEvent) {
		const frame = JSON.stringify(event);
		host.afterPushes(async () => {
			for (const ws of host.ctx.getWebSockets()) {
				const attachment = ws.deserializeAttachment() as
					| (WorkspaceSession & { conversationId?: string | null })
					| null;
				if (
					!attachment?.conversationId ||
					attachment.conversationId === event.conversationId ||
					!(await workspaceSessionAllowed(host.env, attachment)) ||
					!canReadPrivateMemoryChat(
						host.store,
						event.conversationId,
						privateMemoryViewer(attachment),
					)
				)
					continue;
				try {
					ws.send(frame);
				} catch {
					/* a closed socket is dropped by the runtime */
				}
			}
		});
	}

	/** Give a conversation a new name. Every open chat hears it. */
	function renameConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; title: string },
	): void {
		host.bindScope(scope);
		const title = String(input.title ?? "")
			.replace(/\s+/g, " ")
			.trim()
			.slice(0, 80);
		if (!title) throw new Error("A conversation needs a name");
		conversationRow(input.conversationId);
		setTitle(input.conversationId, title);
	}

	/**
	 * Archive a conversation, or put it back. An archived conversation keeps
	 * everything; it only leaves the list. Every open chat hears it.
	 */
	function archiveConversation(
		scope: WorkspaceScope,
		input: { conversationId: string; archived: boolean },
	): void {
		host.bindScope(scope);
		const row = conversationRow(input.conversationId);
		if (input.archived === (row.archived_at !== null)) return;
		if (input.archived)
			withdrawChatApprovals(host, scope.organizationId, input.conversationId);
		const now = new Date().toISOString();
		const archivedAt = input.archived ? now : null;
		host.store.run(
			"UPDATE conversations SET archived_at = ?, updated_at = ? WHERE id = ?",
			archivedAt,
			now,
			input.conversationId,
		);
		announceConversation(
			host.events.append(input.conversationId, {
				type: "conversation.updated",
				conversationId: input.conversationId,
				archivedAt,
				tediId: conversationTediId(input.conversationId),
			}),
		);
	}

	function pinConversation(
		scope: WorkspaceScope,
		{
			conversationId,
			pinned,
		}: {
			conversationId: string;
			pinned: boolean;
		},
	): void {
		host.bindScope(scope);
		const row = conversationRow(conversationId);
		if (pinned === (row.pinned_at !== null)) return;
		const now = new Date().toISOString();
		const pinnedAt = pinned ? now : null;
		host.store.run(
			"UPDATE conversations SET pinned_at = ?, updated_at = ? WHERE id = ?",
			pinnedAt,
			now,
			conversationId,
		);
		announceConversation(
			host.events.append(conversationId, {
				type: "conversation.updated",
				conversationId,
				pinnedAt,
				tediId: conversationTediId(conversationId),
			}),
		);
	}

	/**
	 * Snooze, settle or mark unread for one person. Only that person's open
	 * chats hear it.
	 */
	function setConversationState(
		scope: WorkspaceScope,
		userId: string,
		input: { conversationId: string; change: WorkspaceChatStateChange },
	): void {
		host.bindScope(scope);
		conversationRow(input.conversationId);
		setChatState(host.store, userId, input.conversationId, input.change);
		announceChatStates([userId]);
	}

	/** Sends each person their state again, to their own open chats. */
	function announceChatStates(userIds: readonly string[]) {
		if (!userIds.length) return;
		host.markPersonChats(userIds);
		host.flushPersonChatsSoon(userIds);
		host.afterPushes(async () => {
			const frames = new Map<string, string>();
			for (const ws of host.ctx.getWebSockets()) {
				const session = ws.deserializeAttachment() as WorkspaceSession | null;
				if (
					session?.actorKind !== "user" ||
					session.scopes !== null ||
					!userIds.includes(session.actorId) ||
					!(await workspaceSessionAllowed(host.env, session))
				)
					continue;
				let frame = frames.get(session.actorId);
				if (!frame) {
					frame = JSON.stringify({
						type: "chat_states",
						states: listChatStates(host.store, session.actorId),
					} satisfies WireControlFrame);
					frames.set(session.actorId, frame);
				}
				try {
					ws.send(frame);
				} catch {
					/* a closed socket is dropped by the runtime */
				}
			}
		});
	}

	/**
	 * Delete a conversation with its messages, replies and waiting changes.
	 * This cannot be undone. Files the conversation saved stay in the
	 * workspace. A conversation that is still working is refused, so no reply
	 * writes into a conversation that is gone.
	 */
	function deleteConversation(
		scope: WorkspaceScope,
		conversationId: string,
	): void {
		host.bindScope(scope);
		conversationRow(conversationId);
		if (host.runningTurnIn(conversationId))
			throw new Error("Stop the reply before you delete this conversation");
		withdrawChatApprovals(host, scope.organizationId, conversationId);
		removeConversation(conversationId);
	}

	function removeConversation(
		conversationId: string,
		{
			redirect,
			deletedKey,
		}: {
			redirect?: ConversationAddress;
			deletedKey?: string;
		} = {},
	): void {
		// Read before the turns go; their lists drop it on the next flush.
		const participants = conversationParticipants(host.store, conversationId);
		// It holds only turn progress. Deleted first, so a failure leaves the
		// chat in the list to delete again instead of a store nobody can find.
		deleteWorkspacePiFacet(host.ctx, conversationId);
		host.ctx.storage.transactionSync(() => {
			// The web grants table exists only once a turn has used the web.
			host.store.run(WEB_SCHEMA);
			for (const turn of host.store.exec<{ turn_id: string }>(
				"SELECT turn_id FROM turns WHERE conversation_id = ?",
				conversationId,
			)) {
				host.store.delete(`create-origins:${turn.turn_id}`);
				forgetDecidedCalls(host.store, turn.turn_id);
			}
			forgetTediApprovals(host.store, conversationId);
			host.store.delete(`goal:${conversationId}`);
			for (const approval of host.store.exec<{ approval_id: string }>(
				"SELECT approval_id FROM approvals WHERE conversation_id = ?",
				conversationId,
			)) {
				host.store.delete(`approval-result:${approval.approval_id}`);
				host.store.delete(`approval-wait:${approval.approval_id}`);
			}
			for (const table of [
				"approvals",
				"queued_messages",
				"messages",
				"events",
				"turns",
				"web_domain_grants",
				"chat_schedules",
				"chat_imports",
				"chat_states",
				"chat_pins",
			])
				host.store.run(
					`DELETE FROM ${table} WHERE conversation_id = ?`,
					conversationId,
				);
			// A moved chat keeps its withheld originals here; a deleted one does not.
			if (!redirect)
				host.store.run(
					"DELETE FROM withheld_records WHERE conversation_id = ?",
					conversationId,
				);
			host.store.run("DELETE FROM conversations WHERE id = ?", conversationId);
			host.store.delete(`decision-notes:${conversationId}`);
			host.store.delete(`compaction:${conversationId}`);
			host.store.delete(privateMemoryKey(conversationId));
			host.store.delete(nextMessageKey(conversationId));
			for (const prefix of [
				"approval-mode",
				"image-generations",
				"investigation-offer",
				"work-link",
				"work-offer",
				"work-report",
				"work-subscribe",
			])
				host.store.deleteKeysWithPrefix?.(`${prefix}:${conversationId}:`);
			if (deletedKey) host.store.put(deletedKey, true);
			if (redirect) {
				host.store.put(`conversation-redirect:${conversationId}`, redirect);
				host.store.delete(`conversation-transfer:${conversationId}`);
				host.store.put(
					"conversation-transfers",
					(host.store.get<string[]>("conversation-transfers") ?? []).filter(
						(id) => id !== conversationId,
					),
				);
			}
		});
		host.markPersonChats(participants);
		host.flushPersonChatsSoon();
		workspaceLog.info("Workspace conversation deleted", {
			event: "workspace.conversation_deleted",
			...host.diagnostics(),
		});
		const usage = sumUsageTotals(host.events.usageByConversation().values());
		const frame = JSON.stringify({
			type: "conversation.deleted",
			conversationId,
			cursor: host.events.latestSeq(),
			...(usage ? { usage } : {}),
		} satisfies WireControlFrame);
		// After the events already on their way, so no chat sees the
		// conversation come back.
		host.afterPushes(async () => {
			for (const ws of host.ctx.getWebSockets()) {
				if (
					!(await workspaceSessionAllowed(host.env, ws.deserializeAttachment()))
				)
					continue;
				try {
					ws.send(frame);
				} catch {
					/* a closed socket is dropped by the runtime */
				}
			}
		});
	}

	return {
		listConversations,
		hasConversation,
		conversationTitles,
		listConversationTurnIds,
		assertConversationWritable,
		conversationRow,
		conversationRecipientTurn,
		conversationTurnSentBy,
		conversationTediId,
		conversationModel,
		ensureConversation,
		announceConversation,
		renameConversation,
		regenerateTitle: async (
			scope: WorkspaceScope,
			input: { conversationId: string; userId: string },
		) => {
			assertConversationWritable(input.conversationId);
			return regenerateTitle(scope, input);
		},
		nameConversation,
		archiveConversation,
		pinConversation,
		setConversationState,
		announceChatStates,
		deleteConversation,
		removeConversation,
	};
}
