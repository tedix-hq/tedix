import {
	type Api,
	type AssistantMessage,
	type AssistantMessageEvent,
	type Context,
	type Model,
	type Usage,
} from "@earendil-works/pi-ai";
// The package root loses this module's initializer in the bundled Worker.
import { createModels } from "@earendil-works/pi-ai/models";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { ModelPort } from "./model";
import { answersInPlainText, noAnswerReason } from "./turn-recovery";

export const workspacePiModel = { provider: "workspace", id: "admitted" };

const noUsage: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** The provider's usage receipt; zeroes when it sent none. */
export function reportedUsage(port: ModelPort, usage: Usage): Usage {
	const { input, output, cacheRead, cacheWrite } = usage;
	const totalTokens = input + output + cacheRead + cacheWrite;
	if (
		port.responseMetadata?.().usageReported === false ||
		![input, output, cacheRead, cacheWrite].every(
			(value) => Number.isFinite(value) && value >= 0,
		)
	)
		return noUsage;
	return { ...usage, totalTokens };
}

/**
 * The admitted model as Pi calls it. A reply with neither text nor a tool call
 * is asked for once more, with a shorter context, inside the same request, so
 * the tools this turn already ran are never run again.
 */
export function workspacePiModels(
	port: ModelPort,
	stream: (
		context: Context,
		options: { signal?: AbortSignal; maxTokens: number },
		recovering: boolean,
	) => Promise<AssistantMessageEventStream>,
	observe: (event: AssistantMessageEvent) => Promise<void>,
	completed: (
		context: Pick<Context, "messages">,
		message: AssistantMessage,
	) => Promise<void>,
	failed: (error: string, code?: string | null) => void,
) {
	const model: Model<Api> = {
		...workspacePiModel,
		name: port.id,
		api: "workspace-admitted",
		baseUrl: "",
		input: port.supportsImages ? ["text", "image"] : ["text"],
		reasoning: false,
		contextWindow: port.contextWindow,
		maxTokens: port.maxOutputTokens,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const dispatch = (
		_model: Model<Api>,
		context: Pick<Context, "messages">,
		options?: { signal?: AbortSignal },
	) => {
		const events = new AssistantMessageEventStream();
		const request = {
			signal: options?.signal,
			maxTokens: port.maxOutputTokens,
		};
		/** One provider call; null when the reply had nothing to show. */
		const attempt = async (recovering: boolean) => {
			const source = await stream(context, request, recovering);
			let streamed = "";
			for await (const event of source) {
				await observe(event);
				if (event.type === "text_delta") streamed += event.delta;
				// The end is pushed once its usage and text are settled. A second
				// call starts its own message, so only its end is passed on.
				if (event.type !== "done" && event.type !== "error" && !recovering)
					events.push(event);
			}
			const reply = await source.result();
			const message: AssistantMessage = {
				...reply,
				model: port.responseMetadata?.().model ?? reply.model,
				usage: reportedUsage(port, reply.usage),
			};
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				// A credit refusal reads as the provider SDK's connection error;
				// the person sees why the call was refused instead.
				message.errorMessage =
					port.admissionRefusal?.() ??
					(message.stopReason === "error"
						? port.ownProviderFailed?.()
						: null) ??
					message.errorMessage ??
					`model stopped with ${message.stopReason}`;
				return message;
			}
			const calls = message.content.some((block) => block.type === "toolCall");
			if (recovering && calls && answersInPlainText(port))
				throw new Error(noAnswerReason(message));
			const text = message.content
				.flatMap((block) => (block.type === "text" ? [block.text] : []))
				.join("");
			if (!calls && !text.trim() && !streamed.trim()) {
				if (recovering) throw new Error(noAnswerReason(message));
				return { empty: message.usage };
			}
			if (text && !streamed)
				await observe({
					type: "text_delta",
					contentIndex: 0,
					delta: text,
					partial: message,
				});
			if (!text.trim() && streamed.trim())
				message.content = [
					...message.content,
					{ type: "text", text: streamed },
				];
			return message;
		};
		void (async () => {
			let message: AssistantMessage;
			try {
				const first = await attempt(false);
				if ("empty" in first) {
					message = (await attempt(true)) as AssistantMessage;
					const { usage } = message;
					const { empty } = first;
					// Both calls were paid for. The total says how full the chat is,
					// so it is the full prompt and one answer: a sum of both calls
					// would leave the next reply no room.
					message.usage = {
						...usage,
						input: usage.input + empty.input,
						output: usage.output + empty.output,
						cacheRead: usage.cacheRead + empty.cacheRead,
						cacheWrite: usage.cacheWrite + empty.cacheWrite,
						totalTokens: Math.max(
							usage.totalTokens,
							empty.totalTokens - empty.output + usage.output,
						),
					};
				} else message = first;
				if (message.stopReason !== "error" && message.stopReason !== "aborted")
					await completed(context, message);
			} catch (error) {
				message = {
					role: "assistant",
					content: [],
					api: model.api,
					provider: model.provider,
					model: port.id,
					usage: noUsage,
					stopReason: "error",
					errorMessage: error instanceof Error ? error.message : String(error),
					timestamp: Date.now(),
				};
			}
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				if (message.stopReason === "error" && message.errorMessage)
					failed(message.errorMessage, port.admissionRefusalCode?.());
				events.push({
					type: "error",
					reason: message.stopReason,
					error: message,
				});
			} else
				events.push({
					type: "done",
					// Pi reads the message; a provider never ends a stream "pending".
					reason:
						message.stopReason === "pending" ? "stop" : message.stopReason,
					message,
				});
			events.end(message);
		})();
		return events;
	};
	const models = createModels();
	models.setProvider({
		id: model.provider,
		name: "Workspace admitted model",
		getModels: () => [model],
		auth: {
			apiKey: {
				name: "Workspace inference admission",
				resolve: async () => ({ auth: {}, source: "workspace" }),
			},
		},
		stream: dispatch,
		streamSimple: dispatch,
	});
	return models;
}
