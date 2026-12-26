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
import type { WebMcpToolExecuteOptions } from "@tedix/webmcp-core/model-context";

export interface ChatWebMcpDeps {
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
		]).then(([api, home]) => ({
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
