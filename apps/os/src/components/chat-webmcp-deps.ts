import type { QueryClient } from "@tanstack/react-query";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import type { RespondHomeApprovalInput } from "@tedix/api-contract/schemas/kernel-run-control";
import type {
	HomeRun,
	HomeRunDetail,
} from "@tedix/api-contract/schemas/kernel-runs";
import type {
	EnqueueHomeMessageInput,
	EnqueueHomeMessageOutput,
	HomePlanAssignmentApprovalResult,
} from "@tedix/api-contract/schemas/kernel-runtime";
import type { TediType } from "@tedix/api-contract/schemas/tedi";
import type { WorkspaceRecentChat } from "@tedix/api-contract/schemas/workspace-unread";
import type { WebMcpToolExecuteOptions } from "@tedix/webmcp-core/model-context";
import type {
	readWorkspaceChatMessage,
	sendWorkspaceChatMessage,
	WorkspaceChatMessageResult,
} from "@/lib/workspace-chat-messages";

export interface ChatWebMcpDeps {
	/** Sends in a workspace chat; without a chat id a new private one starts. */
	sendWorkspaceMessage: (
		input: Parameters<typeof sendWorkspaceChatMessage>[1],
	) => Promise<WorkspaceChatMessageResult>;
	readWorkspaceMessage: (
		input: Parameters<typeof readWorkspaceChatMessage>[1],
	) => Promise<WorkspaceChatMessageResult | null>;
	listWorkspaceChats: (
		input: { limit?: number },
		options?: WebMcpToolExecuteOptions,
	) => Promise<{ chats: WorkspaceRecentChat[] }>;
	enqueueMessage: (
		input: EnqueueHomeMessageInput,
		options?: WebMcpToolExecuteOptions,
	) => Promise<EnqueueHomeMessageOutput>;
	listTedis: (
		options?: WebMcpToolExecuteOptions,
	) => Promise<{ data: TediType[] }>;
	listConversations: (
		input: { limit?: number },
		options?: WebMcpToolExecuteOptions,
	) => Promise<{ conversations: HomeConversation[] }>;
	readRun: (
		input: { runId: string },
		options?: WebMcpToolExecuteOptions,
	) => Promise<{ run: HomeRunDetail }>;
	respondApproval: (
		input: RespondHomeApprovalInput,
		options?: WebMcpToolExecuteOptions,
	) => Promise<{
		run: HomeRun;
		assignments: HomePlanAssignmentApprovalResult[];
	}>;
	invalidateConversations: () => void;
	randomUuid: () => string;
}

export type ResolveChatWebMcpDeps = () => Promise<ChatWebMcpDeps>;

export const CHAT_DEEP_LINK = "/chat";

export const chatDeepLink = (conversationId: string) =>
	`/chat?conversation=${encodeURIComponent(conversationId)}`;

export const executeArgs = (options?: WebMcpToolExecuteOptions) =>
	options?.signal ? ([options] as const) : ([] as const);

export function createChatWebMcpDepsLoader(
	queryClient: QueryClient,
): ResolveChatWebMcpDeps {
	// Load browser-only modules on first execution, not when the page registers tools.
	let deps: Promise<ChatWebMcpDeps> | undefined;
	return () =>
		(deps ??= Promise.all([
			import("@/lib/api"),
			import("@/lib/query-options/home"),
			import("@/lib/workspace-chat-messages"),
			import("@/lib/workspace-chat-client"),
			import("@/lib/private-chat-workspace"),
		]).then(([api, home, messages, client, personal]) => ({
			sendWorkspaceMessage: (input) =>
				messages.sendWorkspaceChatMessage(
					{
						workspaceId: personal.privateChatWorkspaceId,
						createClient: client.createWorkspaceChatClient,
					},
					input,
				),
			readWorkspaceMessage: (input) =>
				messages.readWorkspaceChatMessage(
					{ createClient: client.createWorkspaceChatClient },
					input,
				),
			listWorkspaceChats: (input, options) =>
				api.osChatReadApi.workspaceUnread.recentChats(
					input,
					...executeArgs(options),
				),
			enqueueMessage: (input, options) =>
				api.osChatMutationApi.kernelRuntime.enqueueMessage(
					input,
					...executeArgs(options),
				),
			listTedis: (options) =>
				api.osChatReadApi.tedis.list({}, ...executeArgs(options)),
			listConversations: (input, options) =>
				api.osChatReadApi.kernelRuntime.listConversations(
					input,
					...executeArgs(options),
				),
			readRun: (input, options) =>
				api.osChatReadApi.kernelRuntime.readRun(input, ...executeArgs(options)),
			respondApproval: (input, options) =>
				api.osChatMutationApi.kernelRuntime.respondApproval(
					input,
					...executeArgs(options),
				),
			invalidateConversations: () => {
				void queryClient.invalidateQueries({
					queryKey: home.homeConversationsQueryKey(),
				});
			},
			randomUuid: () => crypto.randomUUID(),
		})));
}
