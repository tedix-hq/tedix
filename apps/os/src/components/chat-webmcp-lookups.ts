import type {
	WebMcpToolDef,
	WebMcpToolExecuteOptions,
} from "@tedix/webmcp-core/model-context";
import { webMcpResult } from "@tedix/webmcp-core/model-context";
import { tediChatConversationId } from "@/lib/chat-tedi-conversations";
import {
	CHAT_DEEP_LINK,
	executeArgs,
	type ChatWebMcpDeps,
	type ResolveChatWebMcpDeps,
} from "./chat-webmcp-deps";
import { toWebMcpFailure } from "./webmcp-execute";

export async function availableTedis(
	deps: ChatWebMcpDeps,
	options?: WebMcpToolExecuteOptions,
) {
	const { data } = await deps.listTedis(...executeArgs(options));
	return data.map(({ id, slug, name, displayName, status }) => ({
		id,
		slug,
		name,
		displayName,
		status,
	}));
}

export function buildChatLookupTools(
	resolveDeps: ResolveChatWebMcpDeps,
): WebMcpToolDef[] {
	return [
		{
			name: "list_tedis",
			annotations: { readOnlyHint: true, untrustedContentHint: true },
			description:
				"List the organization's live tedis — its durable agents — with the slug and id used to delegate chat turns to them.",
			inputSchema: {
				type: "object",
				properties: {},
				additionalProperties: false,
			},
			execute: async (_args, executeOptions) => {
				try {
					return webMcpResult({
						tedis: await availableTedis(await resolveDeps(), executeOptions),
					});
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
		{
			name: "list_conversations",
			annotations: { readOnlyHint: true, untrustedContentHint: true },
			description:
				"List the person's recent chats, and older Home chats after them, so an existing one can be continued.",
			inputSchema: {
				type: "object",
				properties: {
					limit: {
						type: "integer",
						minimum: 1,
						maximum: 500,
						description: "Maximum conversations to return.",
					},
				},
				additionalProperties: false,
			},
			execute: async (args, executeOptions) => {
				try {
					const limit =
						typeof args["limit"] === "number" ? args["limit"] : undefined;
					const deps = await resolveDeps();
					const [{ chats }, { conversations }] = await Promise.all([
						deps.listWorkspaceChats(
							limit === undefined ? {} : { limit: Math.min(limit, 100) },
							...executeArgs(executeOptions),
						),
						deps.listConversations(
							limit === undefined ? {} : { limit },
							...executeArgs(executeOptions),
						),
					]);
					return webMcpResult(
						{
							conversations: [
								...chats.map((chat) => ({
									conversationId: tediChatConversationId(
										chat.workspaceId,
										chat.conversationId,
									),
									title: chat.title,
									status: "active" as const,
									lastMessageAt: chat.lastMessageAt,
									messageCount: null,
								})),
								...conversations.map((conversation) => ({
									conversationId: conversation.id,
									title: conversation.title ?? null,
									status: conversation.status,
									lastMessageAt: conversation.lastMessageAt ?? null,
									messageCount: conversation.messageCount ?? null,
								})),
							].slice(0, limit),
						},
						CHAT_DEEP_LINK,
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
	];
}
