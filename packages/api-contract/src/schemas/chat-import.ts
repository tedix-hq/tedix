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

export const ChatImportProviderSchema = z.enum([
	"chatgpt",
	"claude",
	"claude-code",
	"codex",
	T3_CHAT_PROVIDER,
]);
export type ChatImportProvider = z.infer<typeof ChatImportProviderSchema>;

export function chatImportProviderName(provider: ChatImportProvider) {
	return {
		chatgpt: "ChatGPT",
		claude: "Claude",
		"claude-code": "Claude Code",
		codex: "Codex",
		[T3_CHAT_PROVIDER]: T3_CHAT_NAME,
	}[provider];
}

export function chatImportSpeaker(
	provider: ChatImportProvider,
	role: "user" | "assistant",
	sender?: "agent",
) {
	if (role === "assistant") return chatImportProviderName(provider);
	return sender === "agent" ? "Another agent" : "Person";
}

/** The caption of a saved message: who wrote it and where it came from. */
export function chatImportCaption(
	provider: ChatImportProvider,
	role: "user" | "assistant",
	sender?: "agent",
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

export const ChatImportTranscriptSchema = z
	.object({
		provider: ChatImportProviderSchema,
		title: z.string().trim().min(1).max(80),
		messages: z
			.array(
				z.object({
					role: z.enum(["user", "assistant"]),
					text: z
						.string()
						.max(CHAT_IMPORT_MAX_TEXT)
						.refine((text) => !!text.trim()),
					/** Set when another agent, not a person, sent this prompt. */
					sender: z.literal("agent").optional(),
				}),
			)
			.min(1)
			.max(CHAT_IMPORT_MAX_MESSAGES)
			.refine(
				(messages) =>
					messages.reduce((size, message) => size + message.text.length, 0) <=
					CHAT_IMPORT_MAX_TEXT,
			),
	})
	// A part of a long conversation can open in the middle of a reply.
	.refine(
		({ provider, messages }) =>
			provider === T3_CHAT_PROVIDER || messages[0]?.role === "user",
	);
export type ChatImportTranscript = z.infer<typeof ChatImportTranscriptSchema>;

/** Where one saved chat sits in a conversation too long for a single chat. */
export const ChatImportPartSchema = z
	.object({
		number: z.int().min(1).max(CHAT_IMPORT_MAX_PARTS),
		count: z.int().min(2).max(CHAT_IMPORT_MAX_PARTS),
		previousImportId: z.uuid().optional(),
		nextImportId: z.uuid().optional(),
	})
	.refine(({ number, count }) => number <= count);
export type ChatImportPart = z.infer<typeof ChatImportPartSchema>;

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
export type ChatImportSection = z.infer<typeof ChatImportSectionSchema>;

export const ChatImportConfirmInputSchema = z
	.object({
		importId: z.uuid(),
		transcript: ChatImportTranscriptSchema,
		part: ChatImportPartSchema.optional(),
		section: ChatImportSectionSchema.optional(),
	})
	.refine(({ part, section }) => !(part && section));
export type ChatImportConfirmInput = z.infer<
	typeof ChatImportConfirmInputSchema
>;
