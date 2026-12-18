import * as z from "zod";

export const CHAT_IMPORT_ENTRY = "tedix:app/chat-import";
export const CHAT_IMPORT_MAX_MESSAGES = 120;
export const CHAT_IMPORT_MAX_TEXT = 60_000;
export const CHAT_IMPORT_MAX_EXPORT_BYTES = 32 * 1024 * 1024;

export const ChatImportProviderSchema = z.enum([
	"chatgpt",
	"claude",
	"claude-code",
	"codex",
]);
export type ChatImportProvider = z.infer<typeof ChatImportProviderSchema>;

export function chatImportProviderName(provider: ChatImportProvider) {
	return {
		chatgpt: "ChatGPT",
		claude: "Claude",
		"claude-code": "Claude Code",
		codex: "Codex",
	}[provider];
}

export function chatImportSpeaker(
	provider: ChatImportProvider,
	role: "user" | "assistant",
) {
	return role === "user" ? "Person" : chatImportProviderName(provider);
}

export const ChatImportTranscriptSchema = z.object({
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
			}),
		)
		.min(1)
		.max(CHAT_IMPORT_MAX_MESSAGES)
		.refine((messages) => messages[0]?.role === "user")
		.refine(
			(messages) =>
				messages.reduce((size, message) => size + message.text.length, 0) <=
				CHAT_IMPORT_MAX_TEXT,
		),
});
export type ChatImportTranscript = z.infer<typeof ChatImportTranscriptSchema>;

export const ChatImportLinkInputSchema = z.object({ url: z.string().max(512) });
export const ChatImportConfirmInputSchema = z.object({
	importId: z.uuid(),
	transcript: ChatImportTranscriptSchema,
});
export type ChatImportConfirmInput = z.infer<
	typeof ChatImportConfirmInputSchema
>;
