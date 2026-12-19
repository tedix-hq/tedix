import type { Message, ToolCall } from "@earendil-works/pi-ai";
import type { ModelPort } from "./model";
import { priorConversation } from "./prompt";
import { toolResult } from "./turn-tool-results";

const COMPACTION_TRIGGER_RATIO = 0.85;

function estimateContextChars(messages: Message[], systemPrompt = ""): number {
	let chars = systemPrompt.length;
	for (const message of messages) {
		chars += JSON.stringify(message).length;
	}
	return chars;
}

/**
 * Give every tool call in `history` a result. A turn that stopped between a
 * model message and its tool results left calls open, and providers reject a
 * call without a result. Discard results whose calls were lost by older
 * compaction cuts; providers reject those too.
 */
export function closeOpenToolCalls(history: Message[]): Message[] {
	const closed: Message[] = [];
	let open: ToolCall[] = [];
	const close = () => {
		for (const call of open)
			closed.push(
				toolResult(
					call,
					"No result: the turn stopped before this call returned. Check whether it took effect before repeating it.",
					true,
					0,
				),
			);
		open = [];
	};
	for (const message of history) {
		if (message.role === "toolResult") {
			if (!open.some((call) => call.id === message.toolCallId)) continue;
			open = open.filter((call) => call.id !== message.toolCallId);
		} else {
			close();
			if (message.role === "assistant")
				open = message.content.filter(
					(block): block is ToolCall => block.type === "toolCall",
				);
		}
		closed.push(message);
	}
	close();
	return closed;
}

function findCompactionBoundary(history: Message[], retainedChars: number) {
	const maxRows = Math.max(2, Math.floor(history.length * 0.3));
	const earliestCut = Math.max(1, history.length - maxRows);
	let cut = history.length;
	while (cut > earliestCut) {
		// A user or assistant message starts a group. Keep that message and
		// its following tool results together, including any synthetic results.
		let start = cut - 1;
		while (start >= earliestCut && history[start]?.role === "toolResult")
			start -= 1;
		if (start < earliestCut) break;

		retainedChars -= estimateContextChars(
			closeOpenToolCalls(history.slice(start, cut)),
		);
		// An oversized newest group goes into the summary in full. In that
		// case there is no raw history before the new user message.
		if (retainedChars < 0) break;
		cut = start;
	}
	return cut;
}

/** Return the number of stored messages to summarize, or zero if they fit. */
export function compactionCut(input: {
	history: Message[];
	userMessage: Message;
	systemPrompt: string;
	baseSystemPrompt: string;
	model: Pick<ModelPort, "contextWindow" | "maxOutputTokens">;
}): number {
	const { history, userMessage, systemPrompt, baseSystemPrompt, model } = input;
	if (history.length === 0) return 0;
	const inputBudget = model.contextWindow - model.maxOutputTokens;
	const budget = Math.floor(inputBudget * COMPACTION_TRIGGER_RATIO);
	const tokens = Math.ceil(
		estimateContextChars([...history, userMessage], systemPrompt) / 4,
	);
	if (!(tokens > budget)) return 0;

	// Reserve room for the fresh user message and the replacement summary
	// as well as the model's answer.
	const summaryWrapper = priorConversation(" ").length - 1;
	const retainedChars =
		Math.min(budget, inputBudget - model.maxOutputTokens) * 4 -
		estimateContextChars([userMessage], baseSystemPrompt) -
		summaryWrapper;
	return findCompactionBoundary(history, retainedChars);
}
