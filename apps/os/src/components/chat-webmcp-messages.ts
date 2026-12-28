import { EnqueueHomeMessageInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import { parseTediChatConversationId } from "@/lib/chat-tedi-conversations";
import type {
	WebMcpToolDef,
	WebMcpToolExecuteOptions,
} from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import {
	isLocalAiUnavailable,
	LOCAL_AI_UNAVAILABLE,
} from "@/lib/local-inference";
import { deriveToolSchema } from "@/lib/webmcp/derive-schema";
import {
	CHAT_DEEP_LINK,
	chatDeepLink,
	executeArgs,
	type ChatWebMcpDeps,
	type ResolveChatWebMcpDeps,
} from "./chat-webmcp-deps";
import { availableTedis } from "./chat-webmcp-lookups";
import { toWebMcpFailure } from "./webmcp-execute";

// Expose only the chat fields an agent can set. Model routing, attachments,
// and workspace context stay UI-only.
const SEND_CHAT_MESSAGE_SCHEMA = deriveToolSchema(
	EnqueueHomeMessageInputSchema,
	{
		pick: ["content", "conversationId", "delegateToTediId", "idempotencyKey"],
		override: {
			content: { description: "The message text to send." },
			conversationId: {
				description:
					"Existing conversation id (see list_conversations). Omit to start a new chat only the person can open.",
			},
			delegateToTediId: {
				description:
					"Optional tedi id (see list_tedis) to route this turn to that tedi.",
			},
			idempotencyKey: {
				description:
					"Optional stable retry key. Reuse the same value after an uncertain timeout to prevent duplicate sends.",
			},
		},
		additionalProperties: false,
	},
);

async function sendMessage(
	deps: ChatWebMcpDeps,
	args: {
		content: string;
		conversationId?: string;
		delegateToTediId?: string;
		idempotencyKey?: string;
	},
	options?: WebMcpToolExecuteOptions,
) {
	if (isLocalAiUnavailable()) return webMcpError(LOCAL_AI_UNAVAILABLE);
	const { conversationId } = args;
	if (!conversationId || parseTediChatConversationId(conversationId)) {
		const sent = await deps.sendWorkspaceMessage({
			text: args.content,
			conversationId,
			tediId: args.delegateToTediId,
			idempotencyKey: args.idempotencyKey,
			signal: options?.signal,
		});
		return webMcpResult(
			{
				...sent,
				...(sent.status === "running"
					? {
							hint: "Still working. Call get_chat_run_status with this runId and conversationId for the reply.",
						}
					: {}),
			},
			chatDeepLink(sent.conversationId),
		);
	}
	const output = await deps.enqueueMessage(
		{
			conversationId,
			content: args.content,
			idempotencyKey: args.idempotencyKey ?? deps.randomUuid(),
			delegateToTediId: args.delegateToTediId,
		},
		...executeArgs(options),
	);
	if (output.status === "failed" || output.run.status === "failed") {
		return webMcpError(
			output.error ?? "The chat router could not accept the message.",
		);
	}
	if (output.status === "needs_delegation") {
		return webMcpResult(
			{
				conversationId: output.conversationId,
				status: output.status,
				hint: "Pick a tedi and re-send with delegateToTediId, or call delegate_task_to_tedi with its slug.",
				availableTedis: await availableTedis(deps),
			},
			CHAT_DEEP_LINK,
		);
	}
	deps.invalidateConversations();
	return webMcpResult(
		{
			conversationId: output.conversationId,
			idempotencyKey: output.idempotencyKey,
			status: output.status === "completed" ? output.run.status : output.status,
			runId: output.run.id,
			...(output.status === "completed" && output.assistantMessage
				? { content: output.assistantMessage.content }
				: {}),
		},
		CHAT_DEEP_LINK,
	);
}

export function buildChatMessageTools(
	resolveDeps: ResolveChatWebMcpDeps,
): WebMcpToolDef[] {
	return [
		{
			name: "send_chat_message",
			annotations: {
				readOnlyHint: false,
				untrustedContentHint: false,
				consequentialHint: true,
			},
			description:
				"Send a message in a Tedix chat and get the reply. The person sees the chat update live on the Chat page. Omit conversationId to start a new chat only the person can open; name one of the organization's tedis (its agents) in delegateToTediId to have that tedi answer.",
			inputSchema: SEND_CHAT_MESSAGE_SCHEMA,
			execute: async (args, executeOptions) => {
				try {
					const content = args["content"];
					if (typeof content !== "string" || content.trim() === "") {
						return webMcpError(
							"content is required and must be a non-empty string.",
						);
					}
					return await sendMessage(
						await resolveDeps(),
						{
							content,
							conversationId:
								typeof args["conversationId"] === "string"
									? args["conversationId"]
									: undefined,
							delegateToTediId:
								typeof args["delegateToTediId"] === "string"
									? args["delegateToTediId"]
									: undefined,
							idempotencyKey:
								typeof args["idempotencyKey"] === "string" &&
								args["idempotencyKey"].trim() !== ""
									? args["idempotencyKey"]
									: undefined,
						},
						...executeArgs(executeOptions),
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
		{
			name: "delegate_task_to_tedi",
			annotations: { readOnlyHint: false, consequentialHint: true },
			description:
				"Give a task to one of the organization's tedis (its agents) by slug. The task is sent as a chat message that tedi answers, and the person sees the chat update live on the Chat page.",
			inputSchema: {
				type: "object",
				properties: {
					task: {
						type: "string",
						description: "The task to hand to the tedi, as plain text.",
					},
					tediSlug: {
						type: "string",
						description: "Slug of the tedi to delegate to (see list_tedis).",
					},
					conversationId: {
						type: "string",
						description:
							"Existing conversation id to continue in. Omit to start a new chat for this task that only the person can open.",
					},
					idempotencyKey: {
						type: "string",
						description:
							"Optional stable retry key. Reuse the same value after an uncertain timeout to prevent duplicate delegations.",
					},
				},
				required: ["task", "tediSlug"],
				additionalProperties: false,
			},
			execute: async (args, executeOptions) => {
				try {
					const task = args["task"];
					const tediSlug = args["tediSlug"];
					if (typeof task !== "string" || task.trim() === "") {
						return webMcpError(
							"task is required and must be a non-empty string.",
						);
					}
					if (typeof tediSlug !== "string" || tediSlug.trim() === "") {
						return webMcpError("tediSlug is required (see list_tedis).");
					}
					const deps = await resolveDeps();
					const { data } = await deps.listTedis(...executeArgs(executeOptions));
					const tedi = data.find((t) => t.slug === tediSlug);
					if (!tedi) {
						const slugs = data.map((t) => t.slug).join(", ");
						return webMcpError(
							`Unknown tedi slug "${tediSlug}". Valid slugs: ${slugs || "(none — this organization has no live tedis)"}.`,
						);
					}
					return await sendMessage(
						deps,
						{
							content: task,
							conversationId:
								typeof args["conversationId"] === "string"
									? args["conversationId"]
									: undefined,
							delegateToTediId: tedi.id,
							idempotencyKey:
								typeof args["idempotencyKey"] === "string" &&
								args["idempotencyKey"].trim() !== ""
									? args["idempotencyKey"]
									: undefined,
						},
						...executeArgs(executeOptions),
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
	];
}
