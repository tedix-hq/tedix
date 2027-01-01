import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import * as z from "zod";
import {
	AgentBrowserChatDeleteInputSchema,
	AgentBrowserChatDeleteResultSchema,
	AgentBrowserChatReadInputSchema,
	AgentBrowserChatReadResultSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatTurnSchema,
} from "../schemas/agent-browser-chat";
import {
	WorkspaceChatCorrectionDraftSchema,
	WorkspaceChatCorrectionLinksSchema,
	WorkspaceChatCorrectionSendSchema,
	WorkspaceChatCorrectionSourceSchema,
	WorkspaceChatTurnReadInputSchema,
	WorkspaceChatTurnSchema,
} from "../schemas/workspace-chat-turn";
import {
	ChatImportConfirmInputSchema,
	ChatImportFindInputSchema,
	ChatImportFindResultSchema,
	ChatImportHomeCopiesResultSchema,
	ChatImportRefreshInputSchema,
} from "../schemas/chat-import";
import { ChatReadStartInputSchema } from "../schemas/chat-read";
import {
	OsConversationAddressSchema,
	DeclineOsConversationMoveInputSchema,
	MoveOsConversationInputSchema,
	MoveOsConversationResultSchema,
	OsConversationMoveTargetsSchema,
} from "../schemas/os-workspaces";

export const conversationsContract = oc.router({
	readCorrectionDraft: oc
		.route({ method: "GET" })
		.input(z.object({ id: z.uuid() }))
		.output(WorkspaceChatCorrectionDraftSchema),
	correctionRecipients: oc
		.route({ method: "GET" })
		.input(
			WorkspaceChatCorrectionSourceSchema.extend({
				query: z.string().trim().min(2).max(120),
			}),
		)
		.output(
			z.object({
				people: z.array(
					z.object({ id: z.string(), name: z.string(), email: z.string() }),
				),
			}),
		),
	sendCorrection: oc
		.route({ method: "POST" })
		.input(WorkspaceChatCorrectionSendSchema)
		.output(z.object({ delivered: z.literal(true) })),
	readCorrection: oc
		.route({ method: "GET" })
		.input(z.object({ id: z.uuid() }))
		.output(WorkspaceChatCorrectionLinksSchema.extend({ note: z.string() })),
	confirmImport: oc
		.route({ method: "POST" })
		.input(ChatImportConfirmInputSchema)
		.output(OsConversationAddressSchema),
	/** The caller's own chats that an earlier export of a thread became. */
	findImport: oc
		.route({ method: "GET" })
		.input(ChatImportFindInputSchema)
		.output(ChatImportFindResultSchema),
	/** Which chats from the older Home the caller already has a copy of. */
	listHomeCopies: oc
		.route({ method: "GET" })
		.output(ChatImportHomeCopiesResultSchema),
	/** Adds newer messages and chosen files to one of the caller's own imports. */
	refreshImport: oc
		.route({ method: "POST" })
		.input(ChatImportRefreshInputSchema)
		.output(OsConversationAddressSchema),
	/** `/read`: runs one read-only tool and saves it as a new private chat. */
	startRead: oc
		.route({ method: "POST" })
		.input(ChatReadStartInputSchema)
		.output(OsConversationAddressSchema),
	readChatTurn: oc
		.route({
			method: "GET",
			path: "/conversations/turn",
			summary:
				"Read one chat turn's status, model and reply by its id, read-only",
			mcp: {
				tool: "read_workspace_chat_turn",
				nameScopes: { read_workspace_chat_turn: "mcp:messaging" },
				renameFrom: "conversations_read_chat_turn",
				scope: "mcp:apps.read",
			},
		})
		.input(WorkspaceChatTurnReadInputSchema)
		.output(WorkspaceChatTurnSchema),
	readAgentBrowserChat: oc
		.route({
			method: "GET",
			path: "/conversations/agent-browser-chat",
			summary: "Read a verified agent session's test Chat workspace or reply",
			mcp: {
				tool: "read_verified_agent_test_chat",
				nameScopes: { read_verified_agent_test_chat: "mcp:messaging" },
				renameFrom: "conversations_read_agent_browser_chat",
				scope: "mcp:apps.read",
			},
		})
		.input(AgentBrowserChatReadInputSchema)
		.output(AgentBrowserChatReadResultSchema),
	sendAgentBrowserMessage: oc
		.route({
			method: "POST",
			path: "/conversations/agent-browser-chat/messages",
			summary: "Start a test chat with one message as a verified agent",
			mcp: {
				tool: "send_verified_agent_test_message",
				nameScopes: { send_verified_agent_test_message: "mcp:messaging" },
				renameFrom: "conversations_send_agent_browser_message",
				scope: "mcp:apps.write",
			},
		})
		.input(AgentBrowserChatSendInputSchema)
		.output(AgentBrowserChatTurnSchema),
	deleteAgentBrowserChat: oc
		.route({
			method: "POST",
			path: "/conversations/agent-browser-chat/delete",
			summary: "Delete the verified session's own disposable test chat",
			mcp: {
				tool: "delete_verified_agent_test_chat",
				nameScopes: { delete_verified_agent_test_chat: "mcp:messaging" },
				renameFrom: "conversations_delete_agent_browser_chat",
				toolScope: "mcp:apps.write",
				scopeTool: "delete_agent_browser_chat",
				scope: "mcp:apps.write",
			},
		})
		.input(AgentBrowserChatDeleteInputSchema)
		.output(AgentBrowserChatDeleteResultSchema),
	move: oc
		.route({
			method: "POST",
			path: "/conversations/move",
			summary:
				"Move a started chat with its history and outputs to another workspace",
			description:
				"Requires write access to both workspaces. Confirm the visibility change before moving a private chat into a shared workspace.",
			mcp: { tool: "move_os_conversation", scope: "mcp:apps.write" },
		})
		.input(MoveOsConversationInputSchema)
		.output(MoveOsConversationResultSchema),
	declineMove: oc
		.route({
			method: "POST",
			path: "/conversations/decline-move",
			summary: "Record that a proposed chat move was declined",
			description:
				"Saves the declined proposal as the person's placement memory so later proposals improve. Moves nothing.",
			mcp: {
				tool: "decline_chat_move",
				nameScopes: { decline_chat_move: "mcp:messaging" },
				renameFrom: "conversations_decline_move",
				scope: "mcp:apps.write",
			},
		})
		.input(DeclineOsConversationMoveInputSchema)
		.output(z.object({ recorded: z.boolean() })),
	moveTargets: oc
		.route({
			method: "GET",
			path: "/conversations/move-targets",
			summary: "List writable chat destinations",
			mcp: {
				tool: "list_chat_move_targets",
				nameScopes: { list_chat_move_targets: "mcp:messaging" },
				renameFrom: "conversations_move_targets",
				scope: "mcp:apps.read",
			},
		})
		.input(OsConversationAddressSchema.pick({ workspaceId: true }))
		.output(OsConversationMoveTargetsSchema),
	redirect: oc
		.route({
			method: "GET",
			path: "/conversations/redirect",
			summary: "Find where a workspace chat moved",
			mcp: {
				tool: "get_workspace_chat_redirect",
				nameScopes: { get_workspace_chat_redirect: "mcp:messaging" },
				renameFrom: "conversations_redirect",
				scope: "mcp:apps.read",
			},
		})
		.input(OsConversationAddressSchema)
		.output(z.object({ destination: OsConversationAddressSchema.nullable() })),
});
