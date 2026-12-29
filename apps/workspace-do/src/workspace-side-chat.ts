import { chatWithoutMemory } from "./chat-without-memory";
import type { Message } from "@earendil-works/pi-ai";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import { workspaceLog } from "./log";
import type { WorkspaceStorage } from "./runtime";
import { workspaceSessionAccess } from "./session-access";
import { workspaceStub } from "./workspace-service-stubs";
import { privateMemoryReader } from "./workspace-private-memory";

/** Latest text of the parent chat a side chat gets with each message. */
const PARENT_MAX_CHARS = 24_000;
const PARENT_MAX_MESSAGES = 200;

/** What a side chat knows about the chat it belongs to. */
export interface ParentChat {
	title: string | null;
	/** A summary of messages older than the ones below. */
	summary: string | null;
	messages: { role: "user" | "assistant"; text: string }[];
	/** The chat read data that can only be used in private chat. */
	personalRead: boolean;
	organizationMemory?: true;
	/** The chat reads and keeps no memory. */
	withoutMemory?: true;
}

interface Host {
	readonly env: WorkspaceEnv;
	readonly store: Pick<WorkspaceStorage, "exec" | "get">;
}

export function personalReadIn(host: Pick<Host, "store">, id: string) {
	if (privateMemoryReader(host.store, id)) return true;
	return (
		host.store.exec(
			// A tedi's posted part carries the mark of its own chat.
			// A rewind or fork keeps the mark of a read whose step it left behind.
			"SELECT 1 FROM events WHERE conversation_id = ? AND type IN ('step.finished', 'agent_run.ended', 'conversation.rewound', 'conversation.forked') AND json_extract(body, '$.personalRead') = 1 LIMIT 1",
			id,
		).length > 0
	);
}

export function messageText({ content }: Message) {
	return typeof content === "string"
		? content
		: content
				.flatMap((part) => (part.type === "text" ? [part.text] : []))
				.join("\n");
}

/** The parent's side: its latest messages, for a person who can open the chat. */
export async function readParentChat(
	host: Host,
	scope: WorkspaceScope,
	conversationId: string,
	userId: string,
): Promise<ParentChat | null> {
	const access = await workspaceSessionAccess(host.env, {
		scope,
		actorId: userId,
		actorKind: "user",
		scopes: null,
	});
	if (access !== "allowed") return null;
	const memoryReader = privateMemoryReader(host.store, conversationId);
	if (memoryReader && memoryReader !== userId) return null;
	const [chat] = host.store.exec<{ title: string | null }>(
		"SELECT title FROM conversations WHERE id = ?",
		conversationId,
	);
	if (!chat) return null;
	const messages: ParentChat["messages"] = [];
	let room = PARENT_MAX_CHARS;
	for (const row of host.store.exec<{ message: string }>(
		"SELECT message FROM messages WHERE conversation_id = ? ORDER BY seq DESC LIMIT ?",
		conversationId,
		PARENT_MAX_MESSAGES,
	)) {
		const message = JSON.parse(row.message) as Message;
		if (message.role !== "user" && message.role !== "assistant") continue;
		const text = messageText(message).trim();
		if (!text) continue;
		if (text.length > room) {
			// The end of the oldest message that still fits says the most.
			if (room > 200)
				messages.unshift({ role: message.role, text: `…${text.slice(-room)}` });
			break;
		}
		room -= text.length;
		messages.unshift({ role: message.role, text });
	}
	return {
		title: chat.title,
		summary: host.store.get<string>(`compaction:${conversationId}`) ?? null,
		messages,
		personalRead: personalReadIn(host, conversationId),
		...(memoryReader ? { organizationMemory: true as const } : {}),
		...(chatWithoutMemory(host.store, conversationId)
			? { withoutMemory: true as const }
			: {}),
	};
}

/** The side chat's side: which chat of a workspace it belongs to. */
export function parentChatAddress(host: Pick<Host, "store">, id: string) {
	const [row] = host.store.exec<{ parent: string | null }>(
		"SELECT json_extract(body, '$.sideChatParentId') AS parent FROM events WHERE conversation_id = ? AND type IN ('turn.started', 'conversation.rewound') AND json_extract(body, '$.sideChatParentId') IS NOT NULL ORDER BY seq LIMIT 1",
		id,
	);
	const match = /^ws:([^:\s]+):(\S+)$/.exec(row?.parent ?? "");
	return match ? { workspaceId: match[1]!, conversationId: match[2]! } : null;
}

/** Null when this is no side chat, or its parent cannot be read now. */
export async function parentChatOf(
	host: Host,
	scope: WorkspaceScope,
	conversationId: string,
	userId: string,
): Promise<ParentChat | null> {
	const parent = parentChatAddress(host, conversationId);
	if (!parent) return null;
	const parentScope = {
		organizationId: scope.organizationId,
		workspaceId: parent.workspaceId,
	};
	try {
		return parent.workspaceId === scope.workspaceId
			? await readParentChat(host, parentScope, parent.conversationId, userId)
			: await workspaceStub(host.env, parentScope).readParentChat(
					parentScope,
					parent.conversationId,
					userId,
				);
	} catch (error) {
		workspaceLog.warn("The parent of a side chat could not be read", {
			event: "workspace.side_chat_parent_unreadable",
			error,
		});
		return null;
	}
}
