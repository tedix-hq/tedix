/** The org's durable main Home thread — never auto- or provisionally titled. */
export const HOME_MAIN_CONVERSATION_ID = "home:main";

/** CI smoke threads are excluded from the Home sidebar and title generation. */
export const EPHEMERAL_HOME_CONVERSATION_PREFIXES = [
	"home:kernel-steering:",
	"home:mcp-tasks-live-smoke-",
	"home:tedi-coding-delegation-smoke:",
] as const;

export function isEphemeralHomeConversation(conversationId: string): boolean {
	return EPHEMERAL_HOME_CONVERSATION_PREFIXES.some((prefix) =>
		conversationId.startsWith(prefix),
	);
}
