import type {
	WebMcpToolDef,
	WebMcpToolExecuteOptions,
} from "@tedix/webmcp-core/model-context";
import { webMcpResult } from "@tedix/webmcp-core/model-context";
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
				"List the organization's Home chat conversations so an existing thread can be continued in the Chat page.",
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
					const { conversations } = await deps.listConversations(
						limit === undefined ? {} : { limit },
						...executeArgs(executeOptions),
					);
					return webMcpResult(
						{
							conversations: conversations.map((conversation) => ({
								conversationId: conversation.id,
								title: conversation.title ?? null,
								status: conversation.status,
								lastMessageAt: conversation.lastMessageAt ?? null,
								messageCount: conversation.messageCount ?? null,
							})),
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
