import { scrubText, TEDIX_REDACTED } from "@tedix/context-core/trace-safety";
import {
	CHAT_IMPORT_MAX_MESSAGES,
	CHAT_IMPORT_MAX_PARTS,
	CHAT_IMPORT_MAX_TEXT,
	ChatImportTranscriptSchema,
	type ChatImportProvider,
	type ChatImportTranscript,
	T3_CHAT_PROVIDER,
} from "../../schemas/chat-import";
import { T3_CHAT_NAME } from "./chat-source";
import { jsonObject } from "../../utils/chat-import";

type Message = ChatImportTranscript["messages"][number];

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
	{ text, createdBy, attachments }: Record<string, unknown>,
): Message[] {
	if (createdBy === "system") return [];
	const shown = [
		typeof text === "string" ? withoutSecrets(text) : "",
		...(Array.isArray(attachments) ? attachments : []).map(
			() => "[Attachment omitted]",
		),
	]
		.filter((part) => part.trim())
		.join("\n\n");
	if (!shown) return [];
	return [
		{
			role,
			text: shown,
			...(role === "user" && createdBy === "agent"
				? { sender: "agent" as const }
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

/** Splits a history into chats, before a prompt whenever one is in reach. */
function chatParts(messages: Message[]): Message[][] {
	const parts: Message[][] = [];
	let part: Message[] = [];
	let size = 0;
	for (const message of messages) {
		while (
			part.length === CHAT_IMPORT_MAX_MESSAGES ||
			size + message.text.length > CHAT_IMPORT_MAX_TEXT
		) {
			const prompt =
				message.role === "user"
					? -1
					: part.map(({ role }) => role).lastIndexOf("user");
			const end = prompt > 0 ? prompt : part.length;
			parts.push(part.slice(0, end));
			part = part.slice(end);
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

type Thread = { title: string; messages: Message[] };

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
		messages: shown.messages.flatMap(shownMessage),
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
	return {
		title: threadTitle(header.title),
		messages: lines.flatMap((line) => {
			if (!line.trim()) return [];
			const row = parseJson(line);
			if (row === undefined)
				throw new Error(
					"This T3 Code conversation file is incomplete. Save it again and choose the new file.",
				);
			return timelineMessage(row);
		}),
	};
}

/** The chats a history becomes: one, or several when it is too long for one. */
export function chatTranscriptParts({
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
	const parts = chatParts(pieces);
	if (parts.length > CHAT_IMPORT_MAX_PARTS)
		throw new Error(
			`This conversation is too long to import: it would need ${parts.length} chats, and ${CHAT_IMPORT_MAX_PARTS} is the most.`,
		);
	return parts.map((part, index) => {
		const suffix = parts.length > 1 ? ` · ${index + 1}/${parts.length}` : "";
		const transcript = ChatImportTranscriptSchema.safeParse({
			provider,
			title: `${title.slice(0, 80 - suffix.length).trim()}${suffix}`,
			messages: part,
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
export function t3ChatTranscripts({
	title,
	messages,
}: Thread): ChatImportTranscript[] {
	return chatTranscriptParts({ provider: T3_CHAT_PROVIDER, title, messages });
}
