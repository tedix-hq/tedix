import * as z from "zod";

export const AgentBrowserChatGrantSchema = z.strictObject({
	workspaceId: z.uuid(),
	principalIds: z.array(z.uuid()).min(1).max(50),
});

export const AgentBrowserChatReadInputSchema = z.strictObject({
	workspaceId: z.uuid().optional(),
	turnId: z.uuid().optional(),
});

export const AgentBrowserChatWorkspaceSchema = z.object({
	workspaceId: z.uuid(),
	workspaceName: z.string(),
});

export const AgentBrowserChatTurnSchema = z.object({
	conversationId: z.uuid(),
	turnId: z.uuid(),
	status: z.enum(["running", "finished", "failed", "cancelled", "waiting"]),
	reply: z.string().nullable(),
});

export const AgentBrowserChatReadResultSchema =
	AgentBrowserChatWorkspaceSchema.extend({
		turn: AgentBrowserChatTurnSchema.nullable(),
	});

export const AgentBrowserChatDeleteInputSchema = z.strictObject({
	workspaceId: z.uuid(),
	turnId: z.uuid(),
});

export const AgentBrowserChatSendInputSchema =
	AgentBrowserChatDeleteInputSchema.extend({
		text: z.string().trim().min(1).max(2000),
	});

export const AgentBrowserChatDeleteResultSchema = z.object({
	deleted: z.literal(true),
});

export const AGENT_BROWSER_CHAT_PATH = "/api/agent-browser/chat";
export const AGENT_BROWSER_CHAT_ENTRY = "tedix:app/agent-browser-chat";
export const AGENT_BROWSER_CHAT_TOOLS = {
	read: {
		name: "read_agent_browser_chat",
		endpoint: "osWorkspaces/conversations/readAgentBrowserChat",
	},
	send: {
		name: "send_agent_browser_message",
		endpoint: "osWorkspaces/conversations/sendAgentBrowserMessage",
	},
	delete: {
		name: "delete_agent_browser_chat",
		endpoint: "osWorkspaces/conversations/deleteAgentBrowserChat",
	},
} as const;

export type AgentBrowserChatTurn = z.infer<typeof AgentBrowserChatTurnSchema>;

export type AgentBrowserChatOperation =
	| { type: "read" | "delete"; turnId: string }
	| { type: "send"; turnId: string; text: string };

export interface AgentBrowserChatRuntime {
	agentBrowserChat(
		scope: { organizationId: string; workspaceId: string },
		sessionId: string,
		operation: AgentBrowserChatOperation,
	): Promise<AgentBrowserChatTurn | "busy" | "deleted" | null>;
}
