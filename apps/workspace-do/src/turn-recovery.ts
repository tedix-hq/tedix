import type { AssistantMessage, Message } from "@earendil-works/pi-ai";
import type { ModelPort } from "./model";
import { DESCRIBE_BINDING_TOOL, priorConversation } from "./prompt";

/** The raw reason a model reply had nothing to show; the chat words it plainly. */
const NO_ANSWER_PREFIX = "model returned no answer";

export function noAnswerReason(message: AssistantMessage): string {
	const thinking = message.content.some((block) => block.type === "thinking");
	return `${NO_ANSWER_PREFIX}: ${message.model} stopped with "${message.stopReason}" after ${message.usage.output} output tokens${thinking ? ", all of them reasoning" : ""}`;
}

/**
 * Some OpenAI-compatible gateways return an empty completion after a tool
 * result. They recover in text-only mode, without replaying side effects.
 */
export function answersInPlainText(model: Pick<ModelPort, "id">): boolean {
	return model.id.startsWith("gateway/");
}

// Keep the first copy in the stable prefix. Retain every provider call/result
// pair and leave saved history, action results and the active turn untouched.
function replayHistory(history: Message[]): Message[] {
	const seen = new Set<string>();
	const note = "Same declaration as earlier in this conversation.";
	return history.map((message): Message => {
		if (
			message.role !== "toolResult" ||
			message.toolName !== DESCRIBE_BINDING_TOOL ||
			message.isError ||
			message.content.length !== 1
		)
			return message;
		const block = message.content[0];
		if (block?.type !== "text" || block.text.length <= note.length)
			return message;
		if (seen.has(block.text))
			return { ...message, content: [{ type: "text", text: note }] };
		seen.add(block.text);
		return message;
	});
}

/**
 * What a model call reads. After an empty reply it reads less history; this
 * turn stays intact, so the model sees any tool effects it already caused,
 * including holds, and does not repeat them.
 */
export function turnContext(input: {
	model: Pick<ModelPort, "id">;
	systemPrompt: string;
	priorSummary?: string | null;
	history: Message[];
	turn: Message[];
	recovering: boolean;
}): { systemPrompt: string; messages: Message[]; tools: boolean } {
	const { model, systemPrompt, priorSummary, history, turn, recovering } =
		input;
	const messages = [
		...(recovering ? history : replayHistory(history)),
		...turn,
	];
	if (!recovering)
		return {
			systemPrompt: systemPrompt + priorConversation(priorSummary),
			messages,
			tools: true,
		};
	const withoutSummary = Boolean(priorSummary);
	let cut = withoutSummary ? history.length : Math.ceil(history.length / 2);
	while (cut > 0 && messages[cut]?.role === "toolResult") cut += 1;
	const plain = answersInPlainText(model);
	return {
		systemPrompt:
			systemPrompt +
			(plain
				? "\n\nReply in plain text using the available results. Follow the user's requested answer format. Do not call tools. If work is incomplete or waiting for approval, say so."
				: "\n\nKeep reasoning brief and give a visible answer, including anything that is waiting for approval. Do not repeat a tool action that already ran or is waiting.") +
			(withoutSummary
				? " Earlier chat context is unavailable for this reply. If it is needed, tell the person what context to provide before taking action."
				: ""),
		messages: messages.slice(cut),
		tools: !plain,
	};
}
