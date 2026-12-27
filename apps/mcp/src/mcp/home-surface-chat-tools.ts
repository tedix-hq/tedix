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
				"Home conversation to post into. OMIT to post into your own caller-scoped agent thread — that is the right default for probes, smoke tests, and any automated turn. Pass 'home:main' ONLY when the operator explicitly asked you to write into their main Home thread: that is the transcript a human reads in Tedix OS, and validation traffic posted there is indistinguishable from the operator's own messages.",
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
		conversationId: { type: "string", default: "home:main" },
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
			description: "Home conversation id to rename.",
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
			description: "Home conversation id to pin or unpin.",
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
				"Home conversation id to permanently delete. The org's main Home thread cannot be deleted.",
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
			description: "Home conversation id to archive or restore.",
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
			"Read the tenant Home transcript (plan, approval, and async delegation proof) for the caller's organization. Reads still default to the operator's main thread ('home:main') — deliberately NOT symmetric with ask, whose omitted conversationId is caller-scoped. To read back a turn you just posted, pass the conversationId that ask returned.",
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
			"Find a Home conversation title in one page. Follow nextCursor until found or exhausted.",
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
			"List or search the caller organization's Home conversations (chats; the tenant operating threads), with optional search/channel filters.",
		inputSchema: LIST_HOME_CONVERSATIONS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/listConversations",
	},
	{
		name: "rename_conversation",
		description:
			"Rename a Home conversation (chat): update its operator-facing title, shown in Tedix OS and CLI session lists.",
		inputSchema: RENAME_HOME_CONVERSATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/renameConversation",
	},
	{
		name: "pin_conversation",
		description:
			"Pin or unpin a Home conversation (chat). Pins are org-durable and shared across every surface (Tedix OS + CLI) — pinned conversations sort to the top of session lists.",
		inputSchema: PIN_HOME_CONVERSATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/pinConversation",
	},
	{
		name: "archive_conversation",
		description:
			"Archive or restore a Home conversation (chat) without deleting its runtime ledger. Archived conversations are hidden from ordinary lists; pass archived=false to restore one.",
		inputSchema: ARCHIVE_HOME_CONVERSATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/archiveConversation",
	},
	{
		name: "delete_conversation",
		description:
			"Permanently delete a Home conversation (chat) and its conversation-owned runtime content. Active parent and delegated child runs are canceled first; accepted Work Items and child-tedi ledgers remain. A content-free tombstone prevents late events from reviving the conversation. The org's main Home thread cannot be deleted.",
		inputSchema: DELETE_HOME_CONVERSATION_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "kernelRuntime/deleteConversation",
	},
];
