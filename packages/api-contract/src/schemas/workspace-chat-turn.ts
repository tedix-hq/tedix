import * as z from "zod";

// Automatic turns use the IDs from workspace-chat-schedules and workspace-run-reports.
const chatTurnId = z.union([
	z.uuid(),
	z.templateLiteral([
		"chat-schedule:",
		z.uuid(),
		":",
		z.string().regex(/^[0-9]{13}$/),
	]),
	z.templateLiteral([
		z.enum(["review", "checkout", "command-investigation", "command-file"]),
		"-reply:",
		z.uuid(),
	]),
]);

export const WorkspaceChatTurnReadInputSchema = z.strictObject({
	workspaceId: z.uuid().describe("The workspace the chat belongs to."),
	turnId: chatTurnId.describe(
		"The chat turn's id; a workspace chat turn's id is also the runId on its ledger rows.",
	),
});

export const WorkspaceChatTurnSchema = z.object({
	workspaceId: z.uuid(),
	conversationId: z.uuid(),
	turnId: chatTurnId,
	status: z.enum(["running", "finished", "failed", "cancelled", "waiting"]),
	senderKind: z
		.string()
		.describe("Who sent the turn: user, tedi or external_agent."),
	model: z
		.string()
		.nullable()
		.describe("The model that answered; null when no model started."),
	reply: z
		.string()
		.nullable()
		.describe("The reply text, cut to 4000 characters; null without one."),
	error: z
		.string()
		.nullable()
		.describe("Why the turn failed or was cancelled; null otherwise."),
	startedAt: z.string(),
	finishedAt: z.string().nullable(),
});

export const WORKSPACE_CHAT_TURN_TOOL = {
	name: "read_workspace_chat_turn",
	endpoint: "osWorkspaces/conversations/readChatTurn",
} as const;
