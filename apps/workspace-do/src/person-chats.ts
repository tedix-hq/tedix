/**
 * One person's recent workspace chats, so Home can list them next to its own.
 *
 * Each workspace store sends the chats a person took part in as a whole
 * snapshot for that workspace. The index replaces that workspace's entries
 * only when the snapshot is newer than the last one it kept, so a retried or
 * late push cannot bring back a chat that was deleted or archived since.
 * Chat contents never leave the workspace; an entry is a title and a time.
 * Readers check access again before they show an entry.
 */
import {
	applyChatGroupsChange,
	type ChatGroup,
	type ChatGroups,
	type ChatGroupsChange,
} from "@tedix/api-contract/schemas/chat-groups";
import { chatStateFields } from "./chat-states";
import type { WorkspaceStorage } from "./runtime";

/** Most chats one workspace sends for one person. */
export const PERSON_CHATS_PER_WORKSPACE = 50;

export interface PersonChatsOwner {
	organizationId: string;
	userId: string;
}

export interface PersonChatEntry {
	conversationId: string;
	title: string | null;
	lastMessageAt: string;
	pinnedAt?: string;
	/** The tedi that answers the chat; absent for the workspace agent. */
	tediId?: string;
	/** The person's own state, see chat-states.ts. */
	settledAt?: string;
	snoozedUntil?: string;
	unreadAt?: string;
}

export interface PersonChatsSnapshot {
	workspaceId: string;
	/** Grows with every snapshot the workspace sends; older ones are ignored. */
	seq: number;
	chats: PersonChatEntry[];
}

export interface PersonChat extends PersonChatEntry {
	workspaceId: string;
}

export const PERSON_CHATS_SCHEMA = `
CREATE TABLE IF NOT EXISTS person_chat_workspaces (
	workspace_id TEXT PRIMARY KEY,
	seq INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS person_chats (
	workspace_id TEXT NOT NULL,
	conversation_id TEXT NOT NULL,
	title TEXT,
	last_message_at TEXT NOT NULL,
	pinned_at TEXT,
	tedi_id TEXT,
	settled_at TEXT,
	snoozed_until TEXT,
	unread_at TEXT,
	PRIMARY KEY (workspace_id, conversation_id)
);
CREATE INDEX IF NOT EXISTS person_chats_recent ON person_chats(last_message_at);
`;

/** The index object's name in the workspace namespace; never a workspace store's. */
export function personChatsName(owner: PersonChatsOwner): string {
	return `person-chats:${encodeURIComponent(owner.organizationId)}:${encodeURIComponent(owner.userId)}`;
}

/** Applies a snapshot unless a newer one for that workspace is already kept. */
export function applyPersonChats(
	store: WorkspaceStorage,
	snapshot: PersonChatsSnapshot,
): boolean {
	const [kept] = store.exec<{ seq: number }>(
		"SELECT seq FROM person_chat_workspaces WHERE workspace_id = ?",
		snapshot.workspaceId,
	);
	if (kept && kept.seq >= snapshot.seq) return false;
	store.run(
		"DELETE FROM person_chats WHERE workspace_id = ?",
		snapshot.workspaceId,
	);
	for (const chat of snapshot.chats.slice(0, PERSON_CHATS_PER_WORKSPACE))
		store.run(
			"INSERT OR REPLACE INTO person_chats (workspace_id, conversation_id, title, last_message_at, pinned_at, tedi_id, settled_at, snoozed_until, unread_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			snapshot.workspaceId,
			chat.conversationId,
			chat.title,
			chat.lastMessageAt,
			chat.pinnedAt ?? null,
			chat.tediId ?? null,
			chat.settledAt ?? null,
			chat.snoozedUntil ?? null,
			chat.unreadAt ?? null,
		);
	store.run(
		"INSERT OR REPLACE INTO person_chat_workspaces (workspace_id, seq) VALUES (?, ?)",
		snapshot.workspaceId,
		snapshot.seq,
	);
	return true;
}

/** Newest first, across every workspace that sent entries. */
export function listPersonChats(
	store: WorkspaceStorage,
	limit: number,
): PersonChat[] {
	return store
		.exec<{
			workspace_id: string;
			conversation_id: string;
			title: string | null;
			last_message_at: string;
			pinned_at: string | null;
			tedi_id: string | null;
			settled_at: string | null;
			snoozed_until: string | null;
			unread_at: string | null;
		}>(
			"SELECT workspace_id, conversation_id, title, last_message_at, pinned_at, tedi_id, settled_at, snoozed_until, unread_at FROM person_chats ORDER BY pinned_at IS NULL, last_message_at DESC, conversation_id DESC LIMIT ?",
			limit,
		)
		.map((row) => ({
			workspaceId: row.workspace_id,
			conversationId: row.conversation_id,
			title: row.title,
			lastMessageAt: row.last_message_at,
			...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
			...(row.tedi_id ? { tediId: row.tedi_id } : {}),
			...chatStateFields(row),
		}));
}

/**
 * Drops a workspace's entries, for a person who can no longer open it. The
 * kept sequence stays, so an older snapshot still in flight cannot restore
 * them; a newer one after access comes back does.
 */
export function forgetPersonChatWorkspace(
	store: WorkspaceStorage,
	workspaceId: string,
): void {
	store.run("DELETE FROM person_chats WHERE workspace_id = ?", workspaceId);
}

/**
 * The workspaces that sent this person chats. With `withoutListed`, also those
 * with none listed now, where the person may still have archived chats.
 */
export function personChatWorkspaces(
	store: WorkspaceStorage,
	withoutListed = false,
): string[] {
	return store
		.exec<{ workspace_id: string }>(
			withoutListed
				? "SELECT workspace_id FROM person_chat_workspaces"
				: "SELECT DISTINCT workspace_id FROM person_chats",
		)
		.map((row) => row.workspace_id);
}

/**
 * The chats one person took part in, as the workspace sends them: pinned first,
 * then newest. With `before`, the ones last used before that chat.
 */
export function personChatsIn(
	store: WorkspaceStorage,
	userId: string,
	before?: { at: string; id: string },
	limit = PERSON_CHATS_PER_WORKSPACE,
): PersonChatEntry[] {
	return store
		.exec<{
			id: string;
			title: string | null;
			last_message_at: string;
			pinned_at: string | null;
			settled_at: string | null;
			snoozed_until: string | null;
			unread_at: string | null;
		}>(
			`SELECT c.id, c.title, coalesce(c.last_turn_at, c.updated_at) AS last_message_at, c.pinned_at,
				s.settled_at, s.snoozed_until, s.unread_at
			FROM conversations c
			LEFT JOIN chat_states s ON s.conversation_id = c.id AND s.user_id = ?
			WHERE c.archived_at IS NULL AND EXISTS (
				SELECT 1 FROM turns t WHERE t.conversation_id = c.id AND t.actor_kind = 'user' AND t.actor_id = ?
			) ${before ? "AND (coalesce(c.last_turn_at, c.updated_at), c.id) < (?, ?)" : ""}
			ORDER BY ${before ? "" : "c.pinned_at IS NULL, "}last_message_at DESC, c.id DESC LIMIT ?`,
			userId,
			userId,
			...(before ? [before.at, before.id] : []),
			limit,
		)
		.map((row) => ({
			conversationId: row.id,
			title: row.title,
			lastMessageAt: row.last_message_at,
			...(row.pinned_at ? { pinnedAt: row.pinned_at } : {}),
			...chatStateFields(row),
		}));
}

const GROUPS_KEY = "person-chat-groups";

/** The person's own groups. They span workspaces, so the index keeps them. */
export function personChatGroups(store: WorkspaceStorage): ChatGroup[] {
	return store.get<ChatGroup[]>(GROUPS_KEY) ?? [];
}

export function changePersonChatGroups(
	store: WorkspaceStorage,
	change: ChatGroupsChange,
): ChatGroups {
	const result = applyChatGroupsChange(personChatGroups(store), change);
	if (!result.refused) store.put(GROUPS_KEY, result.groups);
	return result;
}

/** A chat that moved to another workspace has a new id and keeps its group. */
export function renameGroupedChat(
	store: WorkspaceStorage,
	from: string,
	to: string,
): void {
	const groups = personChatGroups(store);
	if (!groups.some((group) => group.chatIds.includes(from))) return;
	store.put(
		GROUPS_KEY,
		groups.map((group) => ({
			...group,
			chatIds: [...new Set(group.chatIds.map((id) => (id === from ? to : id)))],
		})),
	);
}

/** Whether the person ever posted in a chat kept here, archived or not. */
export function personHasChatIn(
	store: WorkspaceStorage,
	userId: string,
): boolean {
	return (
		store.exec(
			"SELECT 1 FROM turns t JOIN conversations c ON c.id = t.conversation_id WHERE t.actor_kind = 'user' AND t.actor_id = ? LIMIT 1",
			userId,
		).length > 0
	);
}

/** Queues these people's chat lists for Home, which are sent after a change. */
export function queuePersonChats(
	store: WorkspaceStorage,
	userIds: readonly string[],
): void {
	if (!userIds.length) return;
	const pending =
		store.get<Record<string, number>>("person-chats-pending") ?? {};
	let mark = store.get<number>("person-chats-mark") ?? 0;
	for (const userId of userIds) pending[userId] = ++mark;
	store.put("person-chats-mark", mark);
	store.put("person-chats-pending", pending);
}

/** People who posted in a conversation; they get its entry. */
export function conversationParticipants(
	store: WorkspaceStorage,
	conversationId: string,
): string[] {
	return store
		.exec<{ actor_id: string }>(
			"SELECT DISTINCT actor_id FROM turns WHERE conversation_id = ? AND actor_kind = 'user'",
			conversationId,
		)
		.map((row) => row.actor_id);
}
