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
	error: z
		.string()
		.nullable()
		.optional()
		.describe(
			"Why the turn ended failed or cancelled; null while it runs or when it finished.",
		),
	model: z
		.string()
		.nullable()
		.describe(
			"The model the sender chose for this turn; null when none was chosen.",
		),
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
		modelId: z
			.string()
			.trim()
			.min(1)
			.max(200)
			.optional()
			.describe(
				"Optional chat model for this turn, as the chat model list names it, for example aws-bedrock/us.amazon.nova-micro-v1:0. Limited to models the organization allows in chat; omit it to use the default.",
			),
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
	| { type: "send"; turnId: string; text: string; modelId?: string };

export interface AgentBrowserChatRuntime {
	agentBrowserChat(
		scope: { organizationId: string; workspaceId: string },
		sessionId: string,
		operation: AgentBrowserChatOperation,
	): Promise<AgentBrowserChatTurn | "busy" | "deleted" | null>;
}
