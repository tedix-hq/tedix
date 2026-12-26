import {
	chatImportProviderName,
	chatImportSource,
	type ChatImportProvider,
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
		: jsonObject(data.mapping)
			? "chatgpt"
			: null;
	if (!provider) return;
	const name = provider === "claude" ? data.name : data.title;
	// Claude writes ISO dates; ChatGPT writes seconds since 1970.
	const changed =
		provider === "claude"
			? (data.updated_at ?? data.created_at)
			: (data.update_time ?? data.create_time);
	const time =
		typeof changed === "number" ? changed * 1000 : Date.parse(String(changed));
	// What the source app calls this conversation, to find an earlier import.
	const id =
		provider === "claude" ? data.uuid : (data.conversation_id ?? data.id);
	return {
		data,
		provider,
		id: typeof id === "string" && id ? id.slice(0, 500) : undefined,
		updatedAt: Number.isFinite(time) ? new Date(time).toISOString() : undefined,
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

/** The source app's ID of a message, to find it again in a newer export. */
function messageSource(id: unknown) {
	return typeof id === "string" && id
		? { source: { id: id.slice(0, 500) } }
		: {};
}

function chatGptBranch(data: Record<string, unknown>): unknown[] {
	const mapping = jsonObject(data.mapping);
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
		return text.trim() ? [{ role, text, ...messageSource(message?.id) }] : [];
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
			return text.trim()
				? [{ role, text, ...messageSource(message.uuid) }]
				: [];
		},
	);
}

type HistoryMessage = {
	role: "user" | "assistant";
	text: string;
	source?: { id: string };
};

/** The visible messages of one exported conversation, however long. */
export function chatImportHistory(candidate: Candidate): {
	provider: ChatImportProvider;
	title: string;
	thread?: { threadId: string };
	messages: HistoryMessage[];
} {
	const { data, provider, title, id } = candidate;
	const messages = (
		provider === "chatgpt" ? chatGptMessages(data) : claudeMessages(data)
	) as HistoryMessage[];
	const first = messages[0];
	return {
		provider: chatImportSource(
			provider,
			first?.role === "user" ? first.text : "",
		),
		title,
		...(id ? { thread: { threadId: id } } : {}),
		messages,
	};
}
