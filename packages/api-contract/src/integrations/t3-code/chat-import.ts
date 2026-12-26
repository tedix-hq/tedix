import { scrubText, TEDIX_REDACTED } from "@tedix/context-core/trace-safety";
import {
	CHAT_IMPORT_MAX_MESSAGES,
	CHAT_IMPORT_MAX_PARTS,
	CHAT_IMPORT_MAX_TEXT,
	ChatImportTranscriptSchema,
	type ChatImportFile,
	type ChatImportMessage as Message,
	type ChatImportProvider,
	type ChatImportThread,
	type ChatImportTranscript,
	T3_CHAT_PROVIDER,
} from "../../schemas/chat-import";
import { T3_CHAT_NAME } from "./chat-source";
import { jsonObject } from "../../utils/chat-import";

const SECRET_REMOVED = "[Secret removed]";
/** Credential shapes `scrubText` leaves alone. */
const MORE_SECRETS = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
	/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g,
	/\bglpat-[A-Za-z0-9_-]{20,}/g,
	/\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
	/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
	/\bAIza[A-Za-z0-9_-]{35}/g,
	/(?<=\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]*:[^/\s@]+(?=@)/gi,
];

function withoutSecrets(text: string) {
	return MORE_SECRETS.reduce(
		(out, pattern) => out.replace(pattern, SECRET_REMOVED),
		scrubText(text).replaceAll(TEDIX_REDACTED, SECRET_REMOVED),
	);
}

/** One message of `t3 thread show --json`. */
function shownMessage(value: unknown): Message[] {
	const row = jsonObject(value);
	if (row?.role !== "user" && row?.role !== "assistant") return [];
	return visibleMessage(row.role, row);
}

/** One timeline item of a saved thread file; tools and thinking are items too. */
function timelineMessage(value: unknown): Message[] {
	const item = jsonObject(jsonObject(value)?.item);
	if (item?.type !== "user_message" && item?.type !== "assistant_message")
		return [];
	// A script, an automatic summary request, a cut-off text and a reply still
	// being written are not messages the person saw as such.
	if (
		item.workflowScript ||
		item.idleCompaction ||
		item.textOmitted ||
		item.streaming === true
	)
		return [];
	return visibleMessage(
		item.type === "user_message" ? "user" : "assistant",
		item,
	);
}

function visibleMessage(
	role: Message["role"],
	{ text, createdBy, attachments, messageId, runId }: Record<string, unknown>,
): Message[] {
	if (createdBy === "system") return [];
	const shown = typeof text === "string" ? withoutSecrets(text) : "";
	const files = (Array.isArray(attachments) ? attachments : [])
		.slice(0, 100)
		.flatMap(attachedFile);
	if (!shown.trim() && !files.length) return [];
	return [
		{
			role,
			text: shown,
			...(role === "user" && createdBy === "agent"
				? { sender: "agent" as const }
				: {}),
			...(typeof messageId === "string" || typeof runId === "string"
				? {
						source: {
							...(typeof messageId === "string" ? { id: messageId } : {}),
							...(typeof runId === "string" ? { runId } : {}),
						},
					}
				: {}),
			...(files.length ? { files } : {}),
		},
	];
}

/** Only a file's name and size; its content and any path are never read. */
function attachedFile(value: unknown): ChatImportFile[] {
	const file = jsonObject(value);
	if (typeof file?.id !== "string" || typeof file.name !== "string") return [];
	// A very large file states its real size in a field of its own.
	const size = file.fullSizeBytes ?? file.sizeBytes;
	return [
		{
			id: file.id,
			name:
				withoutSecrets(file.name)
					.replace(/[\x00-\x1f\x7f-\x9f/\\]+/g, " ")
					.trim()
					.slice(0, 255) || "file",
			...(typeof size === "number" && Number.isSafeInteger(size) && size >= 0
				? { size }
				: {}),
		},
	];
}

/** Cuts one text to the size of a chat, at a line end when there is one. */
function textPieces(text: string): string[] {
	const pieces: string[] = [];
	let rest = text;
	while (rest.length > CHAT_IMPORT_MAX_TEXT) {
		const line = rest.lastIndexOf("\n", CHAT_IMPORT_MAX_TEXT - 1) + 1;
		let end = line > CHAT_IMPORT_MAX_TEXT / 2 ? line : CHAT_IMPORT_MAX_TEXT;
		// Never between the two halves of one character.
		if (/[\uD800-\uDBFF]/.test(rest.charAt(end - 1))) end--;
		pieces.push(rest.slice(0, end));
		rest = rest.slice(end);
	}
	return [...pieces, rest].filter((piece) => piece.trim());
}

/** A message, or the pieces of one too long for a chat; files stay on the first. */
function messagePieces(message: Message): Message[] {
	const texts = textPieces(message.text);
	if (texts.length < 2) return [message];
	const { files, ...rest } = message;
	return texts.map((text, index) => ({
		...rest,
		text,
		...(rest.source ? { source: { ...rest.source, piece: index + 1 } } : {}),
		...(files && index === 0 ? { files } : {}),
	}));
}

/**
 * Splits a history into chats, before a prompt whenever one is in reach.
 * `used` is what the first chat already holds, so its part can be empty.
 */
export function chatParts(
	messages: Message[],
	used = { count: 0, size: 0 },
): Message[][] {
	const parts: Message[][] = [];
	let part: Message[] = [];
	let { count, size } = used;
	for (const message of messages) {
		while (
			count + part.length > 0 &&
			(count + part.length >= CHAT_IMPORT_MAX_MESSAGES ||
				size + message.text.length > CHAT_IMPORT_MAX_TEXT)
		) {
			const prompt =
				message.role === "user"
					? -1
					: part.map(({ role }) => role).lastIndexOf("user");
			const end = prompt > 0 || (prompt === 0 && count) ? prompt : part.length;
			parts.push(part.slice(0, end));
			part = part.slice(end);
			count = 0;
			size = part.reduce((sum, { text }) => sum + text.length, 0);
		}
		part.push(message);
		size += message.text.length;
	}
	return [...parts, part];
}

function parseJson(source: string): unknown {
	try {
		return JSON.parse(source);
	} catch {
		return undefined;
	}
}

type Thread = { title: string; thread: ChatImportThread; messages: Message[] };

/** Everything before a reply that was still being written when it was saved. */
function finishedMessages(rows: unknown[], activeRunId: unknown): unknown[] {
	if (typeof activeRunId !== "string") return rows;
	const end = rows.findIndex((value) => {
		const row = jsonObject(value);
		return row?.role === "assistant" && row.runId === activeRunId;
	});
	return end < 0 ? rows : rows.slice(0, end);
}

function threadTitle(title: unknown) {
	return (
		(typeof title === "string" ? withoutSecrets(title).trim() : "") ||
		`${T3_CHAT_NAME} conversation`
	);
}

/** The parsed output of `t3 thread show --json`; undefined for other JSON. */
export function shownT3Thread(value: unknown): Thread | undefined {
	const shown = jsonObject(value);
	const thread = jsonObject(shown?.thread);
	if (typeof thread?.threadId !== "string" || !Array.isArray(shown?.messages))
		return;
	return {
		title: threadTitle(thread.title),
		thread: {
			threadId: thread.threadId,
			...(thread.relationshipToParent ? { side: true as const } : {}),
		},
		messages: finishedMessages(shown.messages, thread.activeRunId).flatMap(
			shownMessage,
		),
	};
}

/**
 * The thread file T3 Code attaches to a message: a header line, then one
 * timeline item per line. Undefined for other files.
 */
export function readT3ThreadFile(source: string): Thread | undefined {
	const [head = "", ...lines] = source.split("\n");
	const header = jsonObject(parseJson(head));
	if (
		typeof header?.threadId !== "string" ||
		typeof header.environmentId !== "string" ||
		typeof header.title !== "string"
	)
		return;
	let side = false;
	const messages = lines.flatMap((line) => {
		if (!line.trim()) return [];
		const row = parseJson(line);
		if (row === undefined)
			throw new Error(
				"This T3 Code conversation file is incomplete. Save it again and choose the new file.",
			);
		// A side conversation repeats what it took over from the other thread.
		side ||= jsonObject(row)?.visibility === "inherited";
		return timelineMessage(row);
	});
	return {
		title: threadTitle(header.title),
		thread: {
			threadId: header.threadId,
			environmentId: header.environmentId,
			...(side ? { side: true as const } : {}),
		},
		messages,
	};
}

/** The chats a history becomes: one, or several when it is too long for one. */
export function chatTranscriptParts({
	messages,
	...source
}: TranscriptSource & { messages: Message[] }): ChatImportTranscript[] {
	if (!messages.length)
		throw new Error("This conversation has no messages to import.");
	return chatTranscripts(source, chatParts(messages.flatMap(messagePieces)));
}

type TranscriptSource = {
	provider: ChatImportProvider;
	title: string;
	thread?: ChatImportThread;
};

/** Names and checks the chats that `parts` become, after `earlier` others. */
export function chatTranscripts(
	{ provider, title, thread }: TranscriptSource,
	parts: Message[][],
	earlier = 0,
): ChatImportTranscript[] {
	const count = earlier + parts.length;
	if (count > CHAT_IMPORT_MAX_PARTS)
		throw new Error(
			`This conversation is too long to import: it would need ${count} chats, and ${CHAT_IMPORT_MAX_PARTS} is the most.`,
		);
	return parts.map((messages, index) => {
		const suffix = count > 1 ? ` · ${earlier + index + 1}/${count}` : "";
		const transcript = ChatImportTranscriptSchema.safeParse({
			provider,
			title: `${title.slice(0, 80 - suffix.length).trim()}${suffix}`,
			...(thread ? { thread } : {}),
			messages,
		});
		if (!transcript.success)
			throw new Error(
				"This conversation is not in a supported order. Choose one that starts with a person’s message and has no single reply over 60,000 characters.",
			);
		return transcript.data;
	});
}

/**
 * A history for one chat, cut into the requests that carry it: the most recent
 * complete turns last, and the earlier messages before them in order.
 */
export function chatImportSections({
	provider,
	title,
	messages,
}: {
	provider: ChatImportProvider;
	title: string;
	messages: Message[];
}): ChatImportTranscript[] {
	const pieces = messages.flatMap((message) =>
		textPieces(message.text).map((text) => ({ ...message, text })),
	);
	if (!pieces.length)
		throw new Error("This conversation has no messages to import.");
	// The last request is what a follow-up question sends to the model.
	let start = pieces.length;
	let remaining = CHAT_IMPORT_MAX_TEXT;
	while (start > 0 && pieces.length - start < CHAT_IMPORT_MAX_MESSAGES) {
		const previous = pieces[start - 1]!;
		if (previous.text.length > remaining) break;
		remaining -= previous.text.length;
		start--;
	}
	while (start < pieces.length - 1 && pieces[start]?.role === "assistant")
		start++;
	const sections = [
		...(start > 0 ? chatParts(pieces.slice(0, start)) : []),
		pieces.slice(start),
	];
	if (sections.length > CHAT_IMPORT_MAX_PARTS)
		throw new Error(
			"This conversation is too long to import. Choose a shorter one.",
		);
	return sections.map((section) => {
		const transcript = ChatImportTranscriptSchema.safeParse({
			provider,
			title,
			messages: section,
		});
		if (!transcript.success)
			throw new Error(
				"This conversation is not in a supported order. Choose one that starts with a person’s message.",
			);
		return transcript.data;
	});
}

/** The chats a thread becomes: one, or several when it is too long for one. */
export function t3ChatTranscripts(thread: Thread): ChatImportTranscript[] {
	return chatTranscriptParts({ provider: T3_CHAT_PROVIDER, ...thread });
}
