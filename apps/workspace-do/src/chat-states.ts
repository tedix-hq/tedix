/**
 * Snooze, settle and mark unread: one person's own view of a chat. Nobody
 * else sees it, and the chat keeps working underneath. A new message, a reply,
 * a failure or a question that waits for a decision brings a snoozed or
 * settled chat back for everyone; a snooze also ends by itself at its time,
 * which readers work out from `snoozedUntil`.
 */
import type {
	WorkspaceChatPersonState,
	WorkspaceChatStateChange,
} from "@tedix/api-contract/schemas/workspace-chat-state";
import type { WorkspaceStorage } from "./runtime";
import type { WireEvent } from "./wire-events";

/** A person's settled chats pile up; the list shows the newest of them. */
const CHAT_STATE_LIMIT = 500;

interface StateColumns {
	settled_at: string | null;
	snoozed_until: string | null;
	unread_at: string | null;
}

export function chatStateFields(row: StateColumns) {
	return {
		...(row.settled_at ? { settledAt: row.settled_at } : {}),
		...(row.snoozed_until ? { snoozedUntil: row.snoozed_until } : {}),
		...(row.unread_at ? { unreadAt: row.unread_at } : {}),
	};
}

export function listChatStates(
	store: WorkspaceStorage,
	userId: string,
): WorkspaceChatPersonState[] {
	return store
		.exec<StateColumns & { conversation_id: string }>(
			"SELECT conversation_id, settled_at, snoozed_until, unread_at FROM chat_states WHERE user_id = ? ORDER BY coalesce(unread_at, settled_at, snoozed_until) DESC LIMIT ?",
			userId,
			CHAT_STATE_LIMIT,
		)
		.map((row) => ({
			conversationId: row.conversation_id,
			...chatStateFields(row),
		}));
}

/** Applies a person's change. Settling ends a snooze, and snoozing unsettles. */
export function setChatState(
	store: WorkspaceStorage,
	userId: string,
	conversationId: string,
	change: WorkspaceChatStateChange,
	now = new Date(),
): void {
	const [kept] = store.exec<StateColumns>(
		"SELECT settled_at, snoozed_until, unread_at FROM chat_states WHERE user_id = ? AND conversation_id = ?",
		userId,
		conversationId,
	);
	const at = now.toISOString();
	let settledAt = kept?.settled_at ?? null;
	let snoozedUntil = kept?.snoozed_until ?? null;
	let unreadAt = kept?.unread_at ?? null;
	if (change.snoozedUntil !== undefined) {
		if (change.snoozedUntil !== null && change.snoozedUntil <= at)
			throw new Error("Choose a snooze time in the future");
		snoozedUntil = change.snoozedUntil;
		if (snoozedUntil) settledAt = null;
	}
	if (change.settled !== undefined) {
		settledAt = change.settled ? (settledAt ?? at) : null;
		if (change.settled) snoozedUntil = null;
	}
	if (change.unread !== undefined)
		unreadAt = change.unread ? (unreadAt ?? at) : null;
	if (!settledAt && !snoozedUntil && !unreadAt) {
		store.run(
			"DELETE FROM chat_states WHERE user_id = ? AND conversation_id = ?",
			userId,
			conversationId,
		);
		return;
	}
	store.run(
		"INSERT OR REPLACE INTO chat_states (user_id, conversation_id, settled_at, snoozed_until, unread_at) VALUES (?, ?, ?, ?, ?)",
		userId,
		conversationId,
		settledAt,
		snoozedUntil,
		unreadAt,
	);
}

/** Whether this event is news that brings a snoozed or settled chat back. */
export function wakesChat(event: WireEvent): boolean {
	return (
		event.type === "turn.started" ||
		event.type === "turn.finished" ||
		(event.type === "approval.requested" && !event.automatic) ||
		event.type === "agent_run.question" ||
		event.type === "agent_run.ended" ||
		event.type === "reminder.posted"
	);
}

/** Brings the chat back; returns the people whose state changed. */
export function wakeChat(
	store: WorkspaceStorage,
	conversationId: string,
): string[] {
	const users = store
		.exec<{ user_id: string }>(
			"SELECT user_id FROM chat_states WHERE conversation_id = ? AND (settled_at IS NOT NULL OR snoozed_until IS NOT NULL)",
			conversationId,
		)
		.map((row) => row.user_id);
	if (!users.length) return users;
	store.run(
		"UPDATE chat_states SET settled_at = NULL, snoozed_until = NULL WHERE conversation_id = ?",
		conversationId,
	);
	store.run(
		"DELETE FROM chat_states WHERE conversation_id = ? AND unread_at IS NULL",
		conversationId,
	);
	return users;
}
