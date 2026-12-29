import { osApi } from "@/lib/api";
import { privateChatWorkspaceId } from "@/lib/private-chat-workspace";
import type { createQuickChatHome } from "@/lib/quick-chat-home";

type QuickChatHome = ReturnType<typeof createQuickChatHome>;

let loaded: Promise<QuickChatHome> | undefined;

/** The chat connection loads when someone opens or uses the quick chat. */
function quickChatHome(): Promise<QuickChatHome> {
	loaded ??= Promise.all([
		import("@/lib/quick-chat-home"),
		import("@/lib/workspace-chat-client"),
	])
		.then(([{ createQuickChatHome }, { createWorkspaceChatClient }]) =>
			createQuickChatHome({
				workspaceId: privateChatWorkspaceId,
				createClient: createWorkspaceChatClient,
				readOlderMessages: async (conversationId) =>
					(
						await osApi.kernelRuntime.readMessages({
							conversationId,
							limit: 100,
						})
					).messages,
			}),
		)
		.catch((error: unknown) => {
			loaded = undefined;
			throw error;
		});
	return loaded;
}

/** Fetches the connection's code as soon as the quick chat opens. */
export function preloadQuickChatHome() {
	void quickChatHome().catch(() => {});
}

export function quickChatHomeOptions(
	authority: { permissions?: readonly string[] } | undefined,
) {
	if (authority?.permissions?.includes("os:run") !== true) return {};
	const home: QuickChatHome = {
		turn: async (input) => (await quickChatHome()).turn(input),
		transcript: async (input) => (await quickChatHome()).transcript(input),
		openTurn: async (input) => (await quickChatHome()).openTurn(input),
		resume: async (input) => (await quickChatHome()).resume(input),
	};
	return { home: { label: "Agent", ...home } };
}
