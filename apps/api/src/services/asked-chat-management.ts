/** Lists and changes a person's chats for callers outside the chat screen. */
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { WorkspaceRecentChat } from "@tedix/api-contract/schemas/workspace-unread";
import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { BaseContext } from "../rpc/context";
import { createError, ErrorCodes } from "../rpc/orpc";
import { chatWorkspaceId } from "../rpc/routers/kernel/conversation-ids";
import { chatPersonOf } from "./asked-chat";
import { listOlderWorkspaceChats } from "./workspace-recent-chats";
import { requireWorkspaceRuntime } from "./workspace-runtime";

type ChatChange =
	| { action: "rename"; title: string }
	| { action: "pin" | "unpin" | "archive" | "restore" | "delete" };

/**
 * Changes a chat in the workspace that keeps it, under the person's own
 * access. False means the conversation is not a workspace chat.
 */
export async function changePersonChat(
	context: BaseContext,
	organizationId: string,
	input: { conversationId: string; change: ChatChange },
): Promise<boolean> {
	const workspaceId = chatWorkspaceId(input.conversationId);
	if (!workspaceId) return false;
	const person = chatPersonOf(context);
	if (!person)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only the person this chat belongs to can change it",
		);
	const scope = { organizationId, workspaceId };
	const id = input.conversationId.slice(
		input.conversationId.lastIndexOf(":") + 1,
	);
	const runtime = requireWorkspaceRuntime(context.env);
	const { change } = input;
	const result = await (change.action === "delete"
		? runtime.deletePersonChat(scope, person.personId, id)
		: runtime.organizePersonChat(
				scope,
				person.personId,
				change.action === "rename"
					? { id, action: "rename", title: change.title.slice(0, 80) }
					: { id, action: change.action },
			));
	if ("refused" in result)
		throw createError(ErrorCodes.CONFLICT, result.refused);
	return true;
}

type ChatPage = {
	conversations: HomeConversation[];
	nextCursor: string | null;
};
type Position = { at: string; id: string };

const positionOf = (chat: HomeConversation): Position => ({
	at: chat.lastMessageAt ?? "",
	id: chat.id,
});
const newestFirst = (a: Position, b: Position) =>
	a.at === b.at
		? a.id < b.id
			? 1
			: a.id > b.id
				? -1
				: 0
		: a.at < b.at
			? 1
			: -1;

function readCursor(cursor: string | null | undefined): Position | null {
	if (!cursor) return null;
	const separator = cursor.indexOf("|");
	return { at: cursor.slice(0, separator), id: cursor.slice(separator + 1) };
}

/** Whether a list for this caller should also hold their workspace chats. */
export function listsPersonChats(context: BaseContext): boolean {
	const person = chatPersonOf(context);
	// Tedix OS lists workspace chats itself and asks here only for older ones.
	return Boolean(
		person && !person.agentId && context.headers.has("X-Tedix-Mcp-Tool-Id"),
	);
}

/** One workspace chat by its id, for a caller that may already open it. */
export async function readPersonChat(
	context: BaseContext,
	organizationId: string,
	conversationId: string,
): Promise<HomeConversation | null> {
	const person = chatPersonOf(context);
	if (!person) return null;
	const chats = await requireWorkspaceRuntime(context.env).listPersonChats(
		{ organizationId, userId: person.personId },
		200,
	);
	const chat = chats.find(
		(entry) =>
			`ws:${entry.workspaceId}:${entry.conversationId}` === conversationId,
	);
	return chat ? chatConversation(organizationId, chat) : null;
}

/** Adds the person's workspace chats to a page of older Home chats, by time. */
export async function withPersonChats(
	context: BaseContext,
	input: {
		organizationId: string;
		limit: number;
		cursor?: string;
		matches: (chat: HomeConversation) => boolean;
	},
	home: ChatPage,
): Promise<ChatPage> {
	const person = chatPersonOf(context);
	if (!person) return home;
	const after = readCursor(input.cursor);
	const page = await listOlderWorkspaceChats(
		coreQueryDb(context.env),
		requireWorkspaceRuntime(context.env),
		{ organizationId: input.organizationId, userId: person.personId },
		{
			before: after
				? { at: after.at, id: after.id.slice(after.id.lastIndexOf(":") + 1) }
				: { at: "9999", id: "" },
			// The most one workspace answers with.
			limit: Math.min(input.limit, 100),
		},
	);
	const chats = page.chats.map((chat) =>
		chatConversation(input.organizationId, chat),
	);
	return mergeChatPages(
		home,
		{
			conversations: chats.filter(input.matches),
			end: page.more && chats.length ? positionOf(chats.at(-1)!) : null,
		},
		input.limit,
	);
}

/**
 * One page out of two lists sorted by time. Nothing older than the place where
 * either list stopped is shown yet, so the next page skips and repeats nothing.
 */
export function mergeChatPages(
	home: ChatPage,
	chats: { conversations: HomeConversation[]; end: Position | null },
	limit: number,
): ChatPage {
	const ends = [readCursor(home.nextCursor), chats.end].filter(
		(end): end is Position => end !== null,
	);
	const end = ends.sort(newestFirst)[0] ?? null;
	const ready = [...home.conversations, ...chats.conversations]
		.sort((a, b) => newestFirst(positionOf(a), positionOf(b)))
		.filter((chat) => !end || newestFirst(positionOf(chat), end) <= 0);
	const conversations = ready.slice(0, limit);
	const next = ready.length > limit ? positionOf(conversations.at(-1)!) : end;
	return { conversations, nextCursor: next && `${next.at}|${next.id}` };
}

function chatConversation(
	organizationId: string,
	chat: Omit<WorkspaceRecentChat, "workspaceName">,
): HomeConversation {
	const id = `ws:${chat.workspaceId}:${chat.conversationId}`;
	return {
		id,
		organizationId,
		title: chat.title ?? id,
		status: "active",
		channel: "home",
		lastMessageAt: chat.lastMessageAt,
		createdAt: chat.lastMessageAt,
		workspaceId: chat.workspaceId,
		metadata: { source: "workspaceChats" },
	};
}
