import {
	AGENT_BROWSER_CHAT_TOOLS,
	AgentBrowserChatReadInputSchema,
	AgentBrowserChatSendInputSchema,
	AgentBrowserChatDeleteInputSchema,
} from "@tedix/api-contract/schemas/agent-browser-chat";
import {
	WORKSPACE_CHAT_TURN_TOOL,
	WorkspaceChatTurnReadInputSchema,
} from "@tedix/api-contract/schemas/workspace-chat-turn";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	DESTRUCTIVE,
	MUTATING,
	READ_ONLY,
	withCompactView,
	type HomeSurfaceToolSpec,
} from "./home-surface-tool-spec";

/**
 * `ask` — drives the kernel (the one way in; there is no
 * alias). idempotencyKey is intentionally not advertised: LLM callers won't
 * supply a stable key, and `kernelRuntime.enqueueMessage` now defaults it
 * server-side.
 */
const ASK_HOME_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		content: {
			type: "string",
			minLength: 1,
			description:
				"The Home turn / message to send to the kernel (e.g. 'check my Gmail', 'review today's invoices').",
		},
		conversationId: {
			type: "string",
			description:
				"The chat to post into: the conversationId an earlier ask returned, or a short name you choose for this task, which finds the same chat again. Omit it to use your own default chat. When you act for a person, the chat is one of that person's private chats in Tedix OS, where they read it and can continue it, so use one chat per task and never post test messages.",
		},
		delegateToTediId: {
			type: "string",
			description:
				"Optional: force delegation to a specific tedi instead of letting the kernel route. Usually omit — Home decides the route.",
		},
		verifyCommand: {
			type: "string",
			minLength: 1,
			maxLength: 500,
			description:
				"Optional, with delegateToTediId: an exact command the delegated tedi must run in its own environment and quote under `Verification output:` before it reports. Home treats a success report without that section as partial.",
		},
		metadata: {
			type: "object",
			additionalProperties: true,
			description:
				"Optional caller metadata to attach to the Home turn. Set correctionOf to a prior homeRunId when this turn explicitly corrects or re-routes that run. Set repositoryPublication to 'git_push' only when the delegated tedi itself must publish its commit with git push from its cloud computer; where it cannot, the request is refused before it starts and names the runner handoff.",
		},
		attachments: {
			type: "array",
			items: {
				type: "object",
				properties: {
					content: { type: "string", minLength: 1 },
					durationMs: {
						type: "number",
						minimum: 1,
						description: "Optional audio duration in milliseconds.",
					},
					fileName: { type: "string" },
					mimeType: { type: "string" },
					size: {
						type: "integer",
						minimum: 0,
						description: "Optional attachment size in bytes.",
					},
					type: { type: "string", enum: ["audio", "file", "image"] },
				},
				required: ["content", "fileName", "mimeType", "type"],
				additionalProperties: false,
			},
			maxItems: 8,
			description:
				"Optional base64 attachments. Audio attachments are voice notes: the kernel transcribes the first audio file before routing the turn.",
		},
	},
	required: ["content"],
	additionalProperties: false,
};

const SYNTHESIZE_SPOKEN_REPLY_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		text: {
			type: "string",
			minLength: 1,
			maxLength: 8192,
			description:
				"Assistant text to synthesize into a real spoken audio reply.",
		},
		voice: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description: "Optional provider voice name.",
		},
	},
	required: ["text"],
	additionalProperties: false,
};

const READ_HOME_MESSAGES_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: {
			type: "string",
			default: "home:main",
			description:
				"The conversationId that ask returned, or the name you gave it.",
		},
		limit: { type: "integer", minimum: 1, maximum: 500 },
		cursor: { type: "string" },
	},
	additionalProperties: false,
};

const LIST_HOME_CONVERSATIONS_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		limit: { type: "integer", minimum: 1, maximum: 500 },
		cursor: { type: "string" },
		search: { type: "string" },
		channel: { type: "string" },
		includeArchived: { type: "boolean" },
	},
	additionalProperties: false,
};

const RENAME_HOME_CONVERSATION_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: {
			type: "string",
			description: "Id of the chat to rename.",
		},
		title: {
			type: "string",
			minLength: 1,
			maxLength: 200,
			description: "New operator-facing title for the conversation.",
		},
	},
	required: ["conversationId", "title"],
	additionalProperties: false,
};

const PIN_HOME_CONVERSATION_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: {
			type: "string",
			description: "Id of the chat to pin or unpin.",
		},
		pinned: {
			type: "boolean",
			description: "true pins the conversation to the top; false unpins it.",
		},
	},
	required: ["conversationId", "pinned"],
	additionalProperties: false,
};

const DELETE_HOME_CONVERSATION_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: {
			type: "string",
			description:
				"Id of the chat to permanently delete. The organization's main Home thread cannot be deleted.",
		},
		reason: {
			type: "string",
			minLength: 1,
			maxLength: 2000,
			description: "Audit reason for permanently deleting this conversation.",
		},
		confirmDestructive: {
			type: "boolean",
			description:
				"Set true only when the operator explicitly requested permanent deletion. Required for stateless MCP clients.",
		},
	},
	required: ["conversationId", "reason", "confirmDestructive"],
	additionalProperties: false,
};

const ARCHIVE_HOME_CONVERSATION_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: {
			type: "string",
			description: "Id of the chat to archive or restore.",
		},
		archived: {
			type: "boolean",
			description: "true archives the conversation; false restores it.",
		},
	},
	required: ["conversationId", "archived"],
	additionalProperties: false,
};

export const HOME_SURFACE_CHAT_TOOL_SPECS: HomeSurfaceToolSpec[] = [
	{
		name: "ask",
		description:
			"Delegate a task to your organization, collaborate with or hand off work to another tedi (a teammate worker / agent), or message Home to act on your behalf — this is the primary way to reach and coordinate other tedis. Drive the kernel: submit a Home turn for the caller's organization and get back the typed route decision (run.metadata.kernelRoute: routeKind + rationale) and the kernel's answer (assistantMessage.content). You do NOT choose a tedi — Home assembles tenant context, decides a route (answer_in_home / propose_tool_write / delegate_tedi / suggest_handoff / run_workflow / ask_human), and either answers, drafts a confirmation, or delegates. Returns the parent homeRunId on run.id, echoed as task.id for the MCP tasks extension (io.modelcontextprotocol/tasks): long turns can outlive short client timeouts — poll tasks/get with task.id (or call read_home_run) to retrieve the outcome. idempotencyKey is generated server-side. This creates a turn — not read-only. Do not use it to check a deploy or health: Home can turn a probe such as \"reply with PONG\" into a question in a person's Needs you list. Read the service's /health endpoint instead, or use send_agent_browser_message for a disposable test chat.",
		inputSchema: ASK_HOME_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/enqueueMessage",
		emitTaskLinkage: true,
	},
	{
		name: WORKSPACE_CHAT_TURN_TOOL.name,
		description:
			"Read one workspace chat turn's status, model and reply by its id, read-only. A chat turn's id is the runId on its billing ledger rows. Agents read turns in the organization's shared workspaces only.",
		inputSchema: zodToToolInputJsonSchema(WorkspaceChatTurnReadInputSchema),
		annotations: READ_ONLY,
		rpcEndpoint: WORKSPACE_CHAT_TURN_TOOL.endpoint,
	},
	{
		name: AGENT_BROWSER_CHAT_TOOLS.read.name,
		description:
			"Read the designated test Chat workspace or this verified session's reply.",
		inputSchema: zodToToolInputJsonSchema(AgentBrowserChatReadInputSchema),
		annotations: READ_ONLY,
		rpcEndpoint: AGENT_BROWSER_CHAT_TOOLS.read.endpoint,
	},
	{
		name: AGENT_BROWSER_CHAT_TOOLS.send.name,
		description:
			"Create a disposable test chat and send its first message as this verified session.",
		inputSchema: zodToToolInputJsonSchema(AgentBrowserChatSendInputSchema),
		annotations: MUTATING,
		rpcEndpoint: AGENT_BROWSER_CHAT_TOOLS.send.endpoint,
	},
	{
		name: AGENT_BROWSER_CHAT_TOOLS.delete.name,
		description:
			"Delete the disposable test chat created by this verified session.",
		inputSchema: zodToToolInputJsonSchema(AgentBrowserChatDeleteInputSchema),
		annotations: DESTRUCTIVE,
		rpcEndpoint: AGENT_BROWSER_CHAT_TOOLS.delete.endpoint,
	},
	{
		name: "read_home_messages",
		description:
			"Read the messages of a chat you asked in with ask, including plans, approvals and the results of delegated work. Pass the conversationId that ask returned. Messages the person typed on the chat screen in Tedix OS are not included.",
		inputSchema: withCompactView(READ_HOME_MESSAGES_SCHEMA),
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readMessages",
		readProjection: "messages",
	},
	{
		name: "read_home_messages_compact",
		description: "Retired name of read_home_messages with view: compact.",
		inputSchema: READ_HOME_MESSAGES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readMessages",
		readProjection: "messages",
		retiredAliasOf: "read_home_messages",
	},
	{
		name: "read_conversation_title",
		description:
			"Find a chat's title in one page. Follow nextCursor until found or exhausted.",
		inputSchema: {
			...LIST_HOME_CONVERSATIONS_SCHEMA,
			properties: {
				...LIST_HOME_CONVERSATIONS_SCHEMA.properties,
				conversationId: { type: "string", minLength: 1 },
			},
			required: ["conversationId"],
		},
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/listConversations",
		readProjection: "title",
	},
	{
		name: "synthesize_spoken_reply",
		description:
			"Synthesize Home/kernel assistant text into a real speech audio attachment payload. Use this for voice-message validation instead of beep or tone fixtures.",
		inputSchema: SYNTHESIZE_SPOKEN_REPLY_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "voice/synthesizeSpokenReply",
	},
	{
		name: "list_conversations",
		description:
			"List or search chats, with optional search/channel filters: the signed-in person's own chats in Tedix OS and the organization's older Home conversations.",
		inputSchema: LIST_HOME_CONVERSATIONS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/listConversations",
	},
	{
		name: "rename_conversation",
		description:
			"Rename a chat. The title shows in Tedix OS and in CLI session lists.",
		inputSchema: RENAME_HOME_CONVERSATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/renameConversation",
	},
	{
		name: "pin_conversation",
		description:
			"Pin or unpin a chat. Pinned chats sort to the top in Tedix OS and the CLI.",
		inputSchema: PIN_HOME_CONVERSATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/pinConversation",
	},
	{
		name: "archive_conversation",
		description:
			"Archive or restore a chat without deleting its run records. Archived chats are hidden from ordinary lists; pass archived=false to restore one.",
		inputSchema: ARCHIVE_HOME_CONVERSATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/archiveConversation",
	},
	{
		name: "delete_conversation",
		description:
			"Permanently delete a chat. For an older Home conversation this also cancels its active runs and removes its saved run content; accepted Work Items and the tedis' own records remain, and the organization's main Home thread cannot be deleted. A late message never brings a deleted chat back.",
		inputSchema: DELETE_HOME_CONVERSATION_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "kernelRuntime/deleteConversation",
	},
];
