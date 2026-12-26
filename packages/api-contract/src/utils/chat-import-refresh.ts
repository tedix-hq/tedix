import {
	chatParts,
	chatTranscripts,
} from "../integrations/t3-code/chat-import";
import {
	type ChatImportFile,
	type ChatImportMessage,
	type ChatImportTranscript,
	chatImportProviderName,
	type SavedChatImport,
	type SavedChatImportMessage,
} from "../schemas/chat-import";

/** Identifies one imported text without keeping a second copy of it. */
export async function chatImportDigest(text: string): Promise<string> {
	const hash = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(text),
	);
	return Array.from(new Uint8Array(hash).subarray(0, 16), (byte) =>
		byte.toString(16).padStart(2, "0"),
	).join("");
}

type FileMessage = ChatImportMessage & { digest: string };

/** A file of a message the chat already holds, which nobody has added yet. */
export type SavedMessageFile = {
	conversationId: string;
	/** Imported messages that chat holds. */
	savedMessages: number;
	messageId: string;
	excerpt: string;
	file: ChatImportFile;
};

export type ChatRefreshPlan = {
	importId: string;
	/** The chat that continues the conversation; new messages go here first. */
	last: { conversationId: string; title: string; savedMessages: number };
	/** New messages for the last chat; may be empty. */
	messages: ChatImportMessage[];
	/** Further requests for the last chat, when it takes any number of messages. */
	more: ChatImportMessage[][];
	/** Chats for the messages that no longer fit in the last one. */
	chats: ChatImportTranscript[];
	/** The place of the first of `chats` in the conversation. */
	nextNumber: number;
	/** Messages whose text differs in the export; the chat keeps its own. */
	changed: number;
	savedFiles: SavedMessageFile[];
};

export type ChatRefresh =
	| { status: "none" }
	| { status: "ready"; plan: ChatRefreshPlan }
	/** `separate`: the person may still import the file as another chat. */
	| { status: "refused"; reason: string; separate: boolean };

/** The same message, by its ID, or by its run and exact text without one. */
function sameMessage(saved: SavedChatImportMessage, message: FileMessage) {
	const source = message.source;
	if (saved.role !== message.role || saved.piece !== source?.piece)
		return false;
	return saved.id && source?.id
		? saved.id === source.id
		: saved.runId === source?.runId && saved.digest === message.digest;
}

/**
 * The messages of `file` that come after those in `saved`. Every saved message
 * must be found again, in order and in one possible way; anything else is not
 * a newer copy of the same conversation.
 */
function newMessages(
	saved: SavedChatImportMessage[],
	file: FileMessage[],
): FileMessage[] | "ambiguous" | "missing" {
	const starts: number[] = [];
	for (let start = 0; start + saved.length <= file.length; start++)
		if (saved.every((row, index) => sameMessage(row, file[start + index]!)))
			starts.push(start);
	if (starts.length > 1) return "ambiguous";
	if (starts.length) return file.slice(starts[0]! + saved.length);

	// A reply that was unfinished last time can now stand between saved
	// messages. Only message IDs can prove that nothing else changed.
	const places = new Map<string, number>();
	for (const [index, { source }] of file.entries()) {
		if (!source?.id) return "missing";
		if (!places.has(source.id)) places.set(source.id, index);
	}
	let after = -1;
	for (const { id, piece } of saved) {
		const place = id === undefined ? undefined : places.get(id);
		if (place === undefined || (place <= after && (piece ?? 1) === 1))
			return "missing";
		after = place;
	}
	const known = new Set(saved.map(({ id }) => id));
	const first = places.get(saved[0]!.id!)!;
	return file.slice(first).filter(({ source }) => !known.has(source!.id));
}

function planFor(
	saved: SavedChatImport,
	transcript: ChatImportTranscript,
	file: FileMessage[],
	oneChat: boolean,
): ChatRefreshPlan | "ambiguous" | "missing" | "elsewhere" {
	const { thread } = transcript;
	if (
		saved.environmentId &&
		thread?.environmentId &&
		saved.environmentId !== thread.environmentId
	)
		return "elsewhere";
	const last = saved.chats.at(-1)!;
	const added = newMessages(last.messages, file);
	if (typeof added === "string") return added;

	const byId = new Map<string, FileMessage>();
	for (const message of file)
		if (message.source?.id && (message.source.piece ?? 1) === 1)
			byId.set(message.source.id, message);
	let changed = 0;
	const savedFiles: SavedMessageFile[] = [];
	for (const { conversationId, messages } of saved.chats)
		for (const row of messages) {
			const message = row.id ? byId.get(row.id) : undefined;
			if (!message || (row.piece ?? 1) > 1) continue;
			if (message.digest !== row.digest) changed++;
			for (const entry of message.files ?? [])
				if (!row.files?.includes(entry.id))
					savedFiles.push({
						conversationId,
						savedMessages: messages.length,
						messageId: row.id!,
						excerpt: message.text.trim().slice(0, 120),
						file: entry,
					});
		}

	const [messages = [], ...rest] = chatParts(
		added.map(({ digest: _, ...message }) => message),
		oneChat
			? undefined
			: {
					count: last.messages.length,
					size: last.messages.reduce((sum, { size }) => sum + size, 0),
				},
	);
	return {
		importId: saved.importId,
		last: {
			conversationId: last.conversationId,
			title: last.title,
			savedMessages: last.messages.length,
		},
		messages,
		more: oneChat ? rest : [],
		chats: oneChat ? [] : chatTranscripts(transcript, rest, last.number),
		nextNumber: last.number + 1,
		changed,
		savedFiles,
	};
}

/**
 * Compares an export with the chats its thread was imported into. It only
 * reads; `none` means the thread has no earlier import to update. With
 * `oneChat` every new message goes to the chat that exists.
 */
export async function planChatRefresh(
	imports: SavedChatImport[],
	transcripts: ChatImportTranscript[],
	oneChat = false,
): Promise<ChatRefresh> {
	const first = transcripts[0];
	if (!first || !imports.length) return { status: "none" };
	const transcript =
		transcripts.length > 1
			? { ...first, title: first.title.replace(/ · \d+\/\d+$/, "") }
			: first;
	const file = await Promise.all(
		transcripts
			.flatMap(({ messages }) => messages)
			.map(async (message) => ({
				...message,
				digest: await chatImportDigest(message.text),
			})),
	);
	const keys = file.flatMap(({ source }) =>
		source?.id ? [`${source.piece ?? 1}:${source.id}`] : [],
	);
	const refused = (reason: string, separate: boolean): ChatRefresh => ({
		status: "refused",
		reason,
		separate,
	});
	const source = chatImportProviderName(transcript.provider);
	if (new Set(keys).size !== keys.length)
		return refused(
			"This file lists the same message more than once, so Tedix can't tell which messages are new. Save the thread again and choose the new file.",
			false,
		);

	const plans = imports.map((saved) =>
		planFor(saved, transcript, file, oneChat),
	);
	const ready = plans.filter((plan) => typeof plan !== "string");
	if (ready.length === 1) return { status: "ready", plan: ready[0]! };
	if (ready.length > 1)
		return refused(
			`This thread was imported ${ready.length} times, and the file fits more than one of the imports: ${ready.map(({ last }) => `“${last.title}”`).join(", ")}. Delete the chat you don't need, then choose the file again.`,
			false,
		);
	if (plans.includes("ambiguous"))
		return refused(
			"The imported messages appear more than once in this file, so Tedix can't tell which messages are new. Nothing was changed.",
			true,
		);
	if (plans.includes("missing"))
		return refused(
			`This file doesn't contain every message of the chat you imported. It can be an older file or hold only the latest messages, or the thread was rewound in ${source}. Save the whole thread again, or import this file as a separate chat.`,
			true,
		);
	return refused(
		`This thread was imported from another ${source} installation, so Tedix can't tell whether it is the same conversation. You can import this file as a separate chat.`,
		true,
	);
}
