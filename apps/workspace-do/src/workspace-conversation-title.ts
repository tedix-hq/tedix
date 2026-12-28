import type { ModelPort } from "./model";

/** A new conversation's name until its first reply names it: the first message. */
export function firstMessageTitle(text: string): string {
	return text.replace(/\s+/g, " ").slice(0, 80);
}

/** Why a chat kept its name, in words for the person who asked. */
export class ChatTitleError extends Error {}

const TITLE_PROMPT =
	"Name this conversation in at most six words. Reply with the name only: no quotes, no full stop.";

/** The model's answer as a name of at most six words, or null when it gave none. */
function generatedTitle(answer: string): string | null {
	const line = answer
		.split("\n")
		.map((part) => part.trim())
		.find(Boolean)
		?.replace(/^title:\s*/i, "")
		.replace(/^["'“‘*#\s]+|["'”’*.!\s]+$/g, "");
	const title = (line ?? "")
		.split(/\s+/)
		.filter(Boolean)
		.slice(0, 6)
		.join(" ")
		.slice(0, 80);
	return title || null;
}

/** `conversation` is the text to name, already cut to a sensible length. */
export async function generateConversationTitle(
	model: ModelPort,
	conversation: string,
): Promise<string | null> {
	const answer = await model
		.stream(
			{
				systemPrompt: TITLE_PROMPT,
				messages: [
					{
						role: "user",
						content: conversation,
						timestamp: Date.now(),
					},
				],
			},
			{ maxTokens: 200, signal: AbortSignal.timeout(20_000) },
		)
		.result();
	if (answer.stopReason === "error" || answer.stopReason === "aborted")
		return null;
	return generatedTitle(
		answer.content
			.filter(
				(block): block is { type: "text"; text: string } =>
					block.type === "text",
			)
			.map((block) => block.text)
			.join(""),
	);
}
