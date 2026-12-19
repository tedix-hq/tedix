import { EnqueueHomeMessageInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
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
					"Existing conversation id (see list_conversations). Omit to start a NEW conversation; use 'home:main' for the org's main Home thread.",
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

async function sendHomeMessage(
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
	// Omitting the ID at the API would select the default Home thread.
	const conversationId = args.conversationId ?? `home:os:${deps.randomUuid()}`;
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
				"Send a message into a Tedix Home chat conversation — the chat router handles it, and the human sees the conversation update live in the Chat page. Omit conversationId to start a new conversation; tedis (the org's durable agents) can be targeted via delegateToTediId.",
			inputSchema: SEND_CHAT_MESSAGE_SCHEMA,
			execute: async (args, executeOptions) => {
				try {
					const content = args["content"];
					if (typeof content !== "string" || content.trim() === "") {
						return webMcpError(
							"content is required and must be a non-empty string.",
						);
					}
					return await sendHomeMessage(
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
				"Delegate a task to one of the org's tedis (durable agents) by slug — the task is sent as a chat turn routed to that worker, and the human sees the conversation update live in the Chat page.",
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
							"Existing conversation id to continue in. Omit to start a NEW conversation for this task.",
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
					return await sendHomeMessage(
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
