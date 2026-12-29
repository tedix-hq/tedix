import type {
	OpenPersonChat,
	PersonChatTurn,
} from "@tedix/api-contract/schemas/person-chat-turns";
import type { BaseContext } from "../rpc/context";
import { createError, ErrorCodes } from "../rpc/orpc";
import { chatWorkspaceId } from "../rpc/routers/kernel/conversation-ids";
import { ensureDefaultOsWorkspace } from "./os-default-workspace";
import { requireWorkspaceRuntime } from "./workspace-runtime";

const conversationKey = (workspaceId: string, chatId: string) =>
	`ws:${workspaceId}:${chatId}`;

/** The workspace that keeps a person's own chats, where a new chat goes too. */
export async function privateChatWorkspaceId(
	context: Pick<BaseContext, "db">,
	input: { organizationId: string; personId: string },
): Promise<string> {
	const workspace = await ensureDefaultOsWorkspace(context.db, {
		organizationId: input.organizationId,
		ownerUserId: input.personId,
		createdByKind: "user",
		createdById: input.personId,
		defaultChats: true,
	});
	if (!workspace)
		throw createError(
			ErrorCodes.CONFLICT,
			"Your private chats could not be opened",
		);
	return workspace.id;
}

/** Opens a chat for a person. A repeat with the same `chatId` changes nothing. */
export async function openPersonChat(
	env: object,
	input: { organizationId: string; workspaceId: string } & OpenPersonChat,
): Promise<string> {
	const { organizationId, workspaceId, ...chat } = input;
	await requireWorkspaceRuntime(env).openPersonChat(
		{ organizationId, workspaceId },
		chat,
	);
	return conversationKey(workspaceId, chat.chatId);
}

/** Names a new private chat first, so something can point at it before it opens. */
export async function newPrivateChat(
	context: Pick<BaseContext, "db" | "env">,
	input: { organizationId: string; personId: string },
) {
	const workspaceId = await privateChatWorkspaceId(context, input);
	const chatId = crypto.randomUUID();
	return {
		conversationId: conversationKey(workspaceId, chatId),
		open: (chat: {
			tediId: string | null;
			title: string;
			text: string;
			reply: string;
		}) =>
			openPersonChat(context.env, { ...input, workspaceId, chatId, ...chat }),
	};
}

/**
 * Runs a turn in a person's workspace chat, and follows the chat when they
 * moved it. `conversationId` is where the chat is now.
 */
export async function runPersonChatTurn(
	env: object,
	input: { organizationId: string; conversationId: string } & Omit<
		PersonChatTurn,
		"chatId"
	>,
): Promise<{ status: "started" | "busy" | "gone"; conversationId: string }> {
	const { organizationId, ...turn } = input;
	let { conversationId } = turn;
	// Each move leaves one forward address.
	for (let hop = 0; hop < 5; hop++) {
		const workspaceId = chatWorkspaceId(conversationId);
		if (!workspaceId) throw new Error("Not a workspace chat");
		const result = await requireWorkspaceRuntime(env).runPersonChatTurn(
			{ organizationId, workspaceId },
			{
				chatId: conversationId.slice(conversationId.lastIndexOf(":") + 1),
				turnId: turn.turnId,
				tediId: turn.tediId,
				text: turn.text,
				displayText: turn.displayText,
			},
		);
		if (result.status !== "moved")
			return { status: result.status, conversationId };
		conversationId = conversationKey(result.workspaceId, result.chatId);
	}
	throw new Error("This chat was moved too many times");
}
