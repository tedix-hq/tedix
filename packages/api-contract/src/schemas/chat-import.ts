import * as z from "zod";
import {
	hasT3ProvenanceNotice,
	T3_CHAT_NAME,
} from "../integrations/t3-code/chat-source";

export const CHAT_IMPORT_ENTRY = "tedix:app/chat-import";
export const CHAT_IMPORT_MAX_MESSAGES = 120;
export const CHAT_IMPORT_MAX_TEXT = 60_000;
/** A long conversation is saved as this many linked chats at most. */
export const CHAT_IMPORT_MAX_PARTS = 100;
export const CHAT_IMPORT_MAX_EXPORT_BYTES = 32 * 1024 * 1024;

/** The provider of conversations saved from a T3 thread. */
export const T3_CHAT_PROVIDER = "t3-code" as const;
/** The provider of chats copied from the older Home into a workspace. */
export const HOME_CHAT_PROVIDER = "tedix-home" as const;

export const ChatImportProviderSchema = z.enum([
	"chatgpt",
	"claude",
	"claude-code",
	"codex",
	T3_CHAT_PROVIDER,
	HOME_CHAT_PROVIDER,
]);
export type ChatImportProvider = z.infer<typeof ChatImportProviderSchema>;

export function chatImportProviderName(provider: ChatImportProvider) {
	return {
		chatgpt: "ChatGPT",
		claude: "Claude",
		"claude-code": "Claude Code",
		codex: "Codex",
		[T3_CHAT_PROVIDER]: T3_CHAT_NAME,
		[HOME_CHAT_PROVIDER]: "Tedix",
	}[provider];
}

export function chatImportSpeaker(
	provider: ChatImportProvider,
	role: "user" | "assistant",
	sender?: ChatImportSender,
) {
	if (role === "assistant") return chatImportProviderName(provider);
	if (sender === "system") return "Automatic message";
	return sender === "agent" ? "Another agent" : "Person";
}

/** Who wrote a saved prompt when it was not a person. */
export const ChatImportSenderSchema = z.enum(["agent", "system"]);
export type ChatImportSender = z.infer<typeof ChatImportSenderSchema>;

/** The caption of a saved message: who wrote it and where it came from. */
export function chatImportCaption(
	provider: ChatImportProvider,
	role: "user" | "assistant",
	sender?: ChatImportSender,
) {
	const speaker = chatImportSpeaker(provider, role, sender);
	return role === "assistant"
		? `${speaker} · Imported`
		: `${speaker} · Imported from ${chatImportProviderName(provider)}`;
}

/**
 * Where a saved conversation really comes from. History once converted to the
 * ChatGPT format was stored as ChatGPT; its opening note names the source.
 */
export function chatImportSource(
	stored: ChatImportProvider,
	firstMessage: string,
): ChatImportProvider {
	return stored === "chatgpt" && hasT3ProvenanceNotice(firstMessage)
		? T3_CHAT_PROVIDER
		: stored;
}

/** A saved message carries at most this many files, like any chat message. */
export const CHAT_IMPORT_MAX_MESSAGE_FILES = 5;

const SourceIdSchema = z.string().min(1).max(500);

/**
 * What the source app calls a message, to find it again in a newer export.
 * An export without message IDs still names the run a message belongs to.
 */
const ChatImportMessageSourceSchema = z.object({
	id: SourceIdSchema.optional(),
	runId: SourceIdSchema.optional(),
	/** Which piece of a message too long for one chat. */
	piece: z.int().min(1).optional(),
});

/**
 * A file the export names but does not contain. `outputId` is the upload a
 * person chose for it; a path or address in the export is never followed.
 */
const ChatImportFileSchema = z.object({
	id: SourceIdSchema,
	name: z.string().trim().min(1).max(255),
	size: z.int().min(0).optional(),
	outputId: z.uuid().optional(),
});
export type ChatImportFile = z.infer<typeof ChatImportFileSchema>;

const ChatImportMessageSchema = z
	.object({
		role: z.enum(["user", "assistant"]),
		text: z.string().max(CHAT_IMPORT_MAX_TEXT),
		/** Set when an agent or the product itself, not a person, wrote this prompt. */
		sender: ChatImportSenderSchema.optional(),
		/** When the message was written, when the source says. */
		at: z.iso.datetime({ offset: true }).optional(),
		source: ChatImportMessageSourceSchema.optional(),
		files: z
			.array(ChatImportFileSchema)
			.min(1)
			.max(100)
			.refine(
				(files) =>
					files.filter((file) => file.outputId).length <=
					CHAT_IMPORT_MAX_MESSAGE_FILES,
			)
			.optional(),
	})
	.refine(({ text, files }) => !!text.trim() || !!files);
export type ChatImportMessage = z.infer<typeof ChatImportMessageSchema>;

const ChatImportMessagesSchema = z
	.array(ChatImportMessageSchema)
	.max(CHAT_IMPORT_MAX_MESSAGES)
	.refine(
		(messages) =>
			messages.reduce((size, message) => size + message.text.length, 0) <=
			CHAT_IMPORT_MAX_TEXT,
	);

/** The conversation in the source app that an export was made from. */
const ChatImportThreadSchema = z.object({
	threadId: SourceIdSchema,
	/** The installation the thread lives on, when the export names it. */
	environmentId: SourceIdSchema.optional(),
	/** A side conversation of another thread. It is always its own chat. */
	side: z.literal(true).optional(),
});
export type ChatImportThread = z.infer<typeof ChatImportThreadSchema>;

export const ChatImportTranscriptSchema = z
	.object({
		provider: ChatImportProviderSchema,
		title: z.string().trim().min(1).max(80),
		thread: ChatImportThreadSchema.optional(),
		messages: ChatImportMessagesSchema.refine(
			(messages) => messages.length > 0,
		),
	})
	// A part of a long conversation can open in the middle of a reply.
	.refine(
		({ provider, messages }) =>
			provider === T3_CHAT_PROVIDER ||
			provider === HOME_CHAT_PROVIDER ||
			messages[0]?.role === "user",
	);
export type ChatImportTranscript = z.infer<typeof ChatImportTranscriptSchema>;

/** Where one saved chat sits in a conversation too long for a single chat. */
export const ChatImportPartSchema = z
	.object({
		number: z.int().min(1).max(CHAT_IMPORT_MAX_PARTS),
		count: z.int().min(2).max(CHAT_IMPORT_MAX_PARTS),
		/** The first chat of this conversation; all its parts share it. */
		firstImportId: z.uuid().optional(),
		previousImportId: z.uuid().optional(),
	})
	.refine(({ number, count }) => number <= count);

/** A saved part's place in its conversation, with the chat before it. */
export type ChatImportPartLink = {
	number: number;
	count: number;
	/** Where the parts were saved; a chat moved since is found from here. */
	workspaceId: string;
	previousConversationId?: string;
};

/**
 * One request of a conversation that is sent to a single chat in several
 * requests, oldest messages first. `before` counts the messages already sent.
 */
export const ChatImportSectionSchema = z
	.object({
		number: z.int().min(1).max(CHAT_IMPORT_MAX_PARTS),
		count: z.int().min(2).max(CHAT_IMPORT_MAX_PARTS),
		before: z.int().min(0),
	})
	.refine(({ number, count }) => number <= count);

export const ChatImportConfirmInputSchema = z
	.object({
		importId: z.uuid(),
		transcript: ChatImportTranscriptSchema,
		part: ChatImportPartSchema.optional(),
		section: ChatImportSectionSchema.optional(),
		/** The person chose a second chat for a thread that is already imported. */
		separate: z.literal(true).optional(),
	})
	.refine(({ part, section }) => !(part && section));
export type ChatImportConfirmInput = z.infer<
	typeof ChatImportConfirmInputSchema
>;

/** One message a chat already holds from its source, without its text. */
const SavedChatImportMessageSchema = ChatImportMessageSourceSchema.extend({
	role: z.enum(["user", "assistant"]),
	/** `chatImportDigest` of the imported text. */
	digest: z.string(),
	size: z.int(),
	/** Source IDs of the files a person added to this message. */
	files: z.array(z.string()).optional(),
});
export type SavedChatImportMessage = z.infer<
	typeof SavedChatImportMessageSchema
>;

/** One earlier import of a thread, with the chats that are left of it. */
const SavedChatImportSchema = z.object({
	importId: z.uuid(),
	environmentId: z.string().optional(),
	chats: z
		.array(
			z.object({
				conversationId: z.uuid(),
				title: z.string(),
				number: z.int(),
				messages: z.array(SavedChatImportMessageSchema),
			}),
		)
		.min(1),
});
export type SavedChatImport = z.infer<typeof SavedChatImportSchema>;

/** The chats from the older Home that the caller has copies of. */
export const ChatImportHomeCopiesResultSchema = z.object({
	copies: z.array(z.object({ threadId: SourceIdSchema, copiedAt: z.string() })),
});
export type ChatImportHomeCopy = z.infer<
	typeof ChatImportHomeCopiesResultSchema
>["copies"][number];

export const ChatImportFindInputSchema = z
	.object({ threadId: SourceIdSchema })
	.strict();
export const ChatImportFindResultSchema = z.object({
	workspaceId: z.uuid(),
	imports: z.array(SavedChatImportSchema),
});

export const ChatImportRefreshInputSchema = z
	.object({
		conversationId: z.uuid(),
		/** Imported messages the chat held when the update was worked out. */
		savedMessages: z.int().min(0),
		messages: ChatImportMessagesSchema,
		/** Files a person chose for messages the chat already holds. */
		files: z
			.array(
				z.object({
					messageId: SourceIdSchema,
					files: z
						.array(ChatImportFileSchema.required({ outputId: true }))
						.min(1)
						.max(CHAT_IMPORT_MAX_MESSAGE_FILES),
				}),
			)
			.max(CHAT_IMPORT_MAX_MESSAGES),
	})
	.refine(({ messages, files }) => messages.length + files.length > 0);
export type ChatImportRefreshInput = z.infer<
	typeof ChatImportRefreshInputSchema
>;

/** What the store did with an update; anything but `saved` left the chat as it was. */
export type ChatImportRefreshOutcome =
	| "saved"
	| "not_private"
	| "missing"
	| "busy"
	| "changed"
	| "file_unavailable";
