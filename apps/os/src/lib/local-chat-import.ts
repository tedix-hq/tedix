import {
	CHAT_IMPORT_MAX_MESSAGES,
	CHAT_IMPORT_MAX_TEXT,
	ChatImportTranscriptSchema,
	type ChatImportTranscript,
	chatImportProviderName,
} from "@tedix/api-contract/schemas/chat-import";
import { jsonObject } from "@tedix/api-contract/utils/chat-import";

function visibleTurn(row: Record<string, unknown>) {
	// Codex also records model inputs as response_items, including injected context.
	// Use only its user-facing events so we don't import those or duplicate turns.
	if (row.type === "event_msg") {
		const event = jsonObject(row.payload);
		if (event?.type !== "user_message" && event?.type !== "agent_message")
			return;
		return {
			provider: "codex",
			role: event.type === "user_message" ? "user" : "assistant",
			text: event.message,
		} as const;
	}
	const role = row.type;
	if (role !== "user" && role !== "assistant") return;
	const message = jsonObject(row.message);
	if (
		message?.role !== role ||
		row.isMeta ||
		row.isSidechain ||
		row.isCompactSummary ||
		row.toolUseResult != null
	)
		return;
	const content = message.content;
	const text = Array.isArray(content)
		? content
				.map(jsonObject)
				.filter(
					(block) => block?.type === "text" && typeof block.text === "string",
				)
				.map((block) => block?.text)
				.join("\n")
		: content;
	if (
		typeof text !== "string" ||
		/^\s*<(?:local-command-|command-|system-reminder>|task-notification>)/.test(
			text,
		)
	)
		return;
	return { provider: "claude-code", role, text } as const;
}

export function readLocalChat(source: string) {
	const messages: ChatImportTranscript["messages"] = [];
	let provider: "claude-code" | "codex" | undefined;
	for (const line of source.split("\n")) {
		if (!line.trim()) continue;
		let row;
		try {
			row = jsonObject(JSON.parse(line));
		} catch {
			throw new Error(
				"This session contains invalid JSON. Choose a complete JSONL file.",
			);
		}
		if (!row) continue;
		const turn = visibleTurn(row);
		if (!turn || typeof turn.text !== "string" || !turn.text.trim()) continue;
		if (provider && provider !== turn.provider)
			throw new Error("Choose a single Claude Code or Codex session.");
		provider = turn.provider;
		messages.push({ role: turn.role, text: turn.text });
	}
	if (!provider)
		throw new Error("No Claude Code or Codex messages found in this file.");

	// Keep the most recent complete turns within the private Chats import limits.
	let start = messages.length;
	let remaining = CHAT_IMPORT_MAX_TEXT;
	while (start > 0 && messages.length - start < CHAT_IMPORT_MAX_MESSAGES) {
		const previous = messages[start - 1];
		if (!previous || previous.text.length > remaining) break;
		remaining -= previous.text.length;
		start--;
	}
	while (messages[start]?.role === "assistant") start++;
	const first = messages[start];
	if (!first)
		throw new Error(
			"No complete turn fits. Choose a shorter session with a user message.",
		);
	return {
		omitted: start > 0,
		transcript: ChatImportTranscriptSchema.parse({
			provider,
			title: `${chatImportProviderName(provider)}: ${first.text.trim()}`.slice(
				0,
				80,
			),
			messages: messages.slice(start),
		}),
	};
}
