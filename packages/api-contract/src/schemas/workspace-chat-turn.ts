import * as z from "zod";

const UUID = "[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}";
/**
 * Every id a workspace gives to a turn it starts. A person's message has a
 * plain UUID. Automatic turns are named in workspace-chat-schedules,
 * workspace-run-reports, workspace-investigation-offers and
 * workspace-conversation-work-reports. A command follow-up is named after the
 * turn that started the command, which can itself be an automatic one.
 */
const chatTurnId = z
	.string()
	.max(500)
	.regex(
		new RegExp(
			`^(?:command-(?:investigation|file|summary)-reply:)*(?:${[
				UUID,
				`chat-schedule:${UUID}:[0-9]{13}`,
				`(?:review|checkout|investigation-offer)-reply:${UUID}`,
				`agent-run-ended:(?:evt_machine_command_)?${UUID}`,
				`work-report:${UUID}:[0-9]{16}:${UUID}`,
			].join("|")})$`,
		),
		"Give a chat turn's id as activity shows it",
	);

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

export const WorkspaceChatCorrectionSourceSchema =
	WorkspaceChatTurnReadInputSchema.extend({ outputId: z.uuid() });

export const WorkspaceChatCorrectionDraftSchema =
	WorkspaceChatCorrectionSourceSchema.extend({
		note: z.string().trim().min(1).max(2000),
	});

export const WorkspaceChatCorrectionSendSchema =
	WorkspaceChatCorrectionDraftSchema.extend({
		requestId: z.uuid(),
		recipientId: z.string().min(1).max(255),
	});

export const WorkspaceChatCorrectionLinksSchema = z.object({
	answer: z.string(),
	source: z.string(),
});

export type PrepareWorkspaceChatCorrection = z.infer<
	typeof WorkspaceChatCorrectionDraftSchema
> & {
	organizationId: string;
	senderSubject: string;
	conversationId: string;
};
