import {
	ChatImportTranscriptSchema,
	chatImportProviderName,
	type ChatImportTranscript,
} from "../schemas/chat-import";

export function jsonObject(
	value: unknown,
): Record<string, unknown> | undefined {
	if (value && typeof value === "object" && !Array.isArray(value))
		return value as Record<string, unknown>;
}

export function chatImportCandidate(value: unknown) {
	const data = jsonObject(value);
	if (!data) return;
	const provider = Array.isArray(data.chat_messages)
		? "claude"
		: jsonObject(data.mapping) || Array.isArray(data.linear_conversation)
			? "chatgpt"
			: null;
	if (!provider) return;
	const name = provider === "claude" ? data.name : data.title;
	return {
		data,
		provider,
		title:
			(typeof name === "string" ? name.trim().slice(0, 80) : "") ||
			`${chatImportProviderName(provider)} conversation`,
	} as const;
}

type Candidate = NonNullable<ReturnType<typeof chatImportCandidate>>;

export function readChatExport(source: string): Candidate[] {
	let parsed: unknown;
	try {
		parsed = JSON.parse(source);
	} catch {
		throw new Error(
			"Choose the conversations JSON file from a ChatGPT or Claude export.",
		);
	}
	const rows = Array.isArray(parsed) ? parsed : [parsed];
	const candidates = rows
		.map(chatImportCandidate)
		.filter((row) => row !== undefined);
	if (!candidates.length)
		throw new Error(
			"This JSON file is not a supported ChatGPT or Claude conversation export.",
		);
	return candidates;
}

function chatGptBranch(data: Record<string, unknown>): unknown[] {
	const mapping = jsonObject(data.mapping);
	if (Array.isArray(data.linear_conversation)) {
		return data.linear_conversation.map((entry) => {
			const node = jsonObject(entry);
			return node && "message" in node
				? node
				: typeof node?.id === "string"
					? mapping?.[node.id]
					: undefined;
		});
	}
	if (!mapping || typeof data.current_node !== "string") return [];
	const branch: unknown[] = [];
	const seen = new Set<string>();
	let id: unknown = data.current_node;
	while (typeof id === "string") {
		if (seen.has(id) || !Object.hasOwn(mapping, id)) return [];
		const node = jsonObject(mapping[id]);
		if (!node) return [];
		seen.add(id);
		branch.push(node);
		id = node.parent;
	}
	return branch.reverse();
}

function chatGptMessages(data: Record<string, unknown>): unknown[] {
	return chatGptBranch(data).flatMap((entry) => {
		const message = jsonObject(jsonObject(entry)?.message);
		const role = jsonObject(message?.author)?.role;
		const content = jsonObject(message?.content);
		if (
			(role !== "user" && role !== "assistant") ||
			jsonObject(message?.metadata)?.is_visually_hidden_from_conversation ===
				true ||
			(message?.recipient != null && message.recipient !== "all") ||
			(content?.content_type !== "text" &&
				content?.content_type !== "multimodal_text")
		)
			return [];
		const text = (Array.isArray(content.parts) ? content.parts : [])
			.map((part: unknown) =>
				typeof part === "string" ? part : "[Attachment omitted]",
			)
			.join("\n\n");
		return text.trim() ? [{ role, text }] : [];
	});
}

function claudeMessages(data: Record<string, unknown>): unknown[] {
	return (Array.isArray(data.chat_messages) ? data.chat_messages : []).flatMap(
		(entry: unknown) => {
			const message = jsonObject(entry);
			const role = message?.sender === "human" ? "user" : message?.sender;
			if (!message || (role !== "user" && role !== "assistant")) return [];
			const blocks = Array.isArray(message.content) ? message.content : [];
			const blockText = blocks
				.map((part: unknown) => jsonObject(part))
				.filter(
					(block) => block?.type === "text" && typeof block.text === "string",
				)
				.map((block) => block?.text)
				.join("\n\n");
			const fallback = typeof message.text === "string" ? message.text : "";
			const attachment = [message.attachments, message.files].some(
				(value) => Array.isArray(value) && value.length > 0,
			);
			const text =
				blockText || fallback || (attachment ? "[Attachment omitted]" : "");
			return text.trim() ? [{ role, text }] : [];
		},
	);
}

export function readChatImportConversation(
	candidate: Candidate,
): ChatImportTranscript {
	const { data, provider, title } = candidate;
	const messages =
		provider === "chatgpt" ? chatGptMessages(data) : claudeMessages(data);
	const result = ChatImportTranscriptSchema.safeParse({
		provider,
		title,
		messages,
	});
	if (!result.success) {
		if (!messages.length)
			throw new Error("This conversation has no supported messages to import.");
		throw new Error(
			"This conversation is too long or is not in a supported order. Choose a smaller conversation that starts with a person’s message.",
		);
	}
	return result.data;
}
