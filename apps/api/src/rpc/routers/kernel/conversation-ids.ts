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

const WORKSPACE_CHAT_ID = /^ws:([0-9a-f-]{36}):[A-Za-z0-9_-]{1,64}$/i;

/**
 * The workspace of a run started from a workspace chat, whose conversation id
 * is `ws:<workspace>:<chat>`. The chat itself lives in the workspace, so such a
 * run gets no Home chat, and that workspace's access rules decide who sees it.
 */
export function chatWorkspaceId(conversationId: string): string | null {
	return WORKSPACE_CHAT_ID.exec(conversationId)?.[1] ?? null;
}
