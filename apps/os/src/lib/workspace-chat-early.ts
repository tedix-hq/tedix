import {
	createWorkspaceChatClient,
	type WorkspaceChatClient,
	type WorkspaceChatClientOptions,
} from "./workspace-chat-client";

/** A chat nobody picked up, such as after a refused workspace, closes again. */
const UNUSED_CHAT_MS = 10_000;

let early: {
	options: WorkspaceChatClientOptions;
	client: WorkspaceChatClient;
	timer: ReturnType<typeof setTimeout>;
} | null = null;
const mounted = new Map<WorkspaceChatClient, string>();

function closeEarlyChat() {
	if (!early) return;
	clearTimeout(early.timer);
	early.client.close();
	early = null;
}

/**
 * Connect a workspace's chat when its link is pointed at, or at the click. The
 * click keeps the connection that pointing started, unless it is failing.
 */
export function openWorkspaceChatEarly(
	workspaceId: string,
	conversationId: string | null,
): void {
	// Preload and navigation can finish importing this module on either side of
	// the pane's mount. Once the pane owns the chat, it also owns reconnects.
	for (const [client, workspace] of mounted) {
		if (
			workspace === workspaceId &&
			client.getConversationId() === conversationId
		)
			return;
	}
	const phase = early?.client.getSnapshot().connection.phase;
	if (
		early?.options.workspaceId === workspaceId &&
		early.options.conversationId === conversationId &&
		(phase === "connecting" || phase === "open")
	) {
		clearTimeout(early.timer);
		early.timer = setTimeout(closeEarlyChat, UNUSED_CHAT_MS);
		return;
	}
	closeEarlyChat();
	const options: WorkspaceChatClientOptions = { workspaceId, conversationId };
	early = {
		options,
		client: createWorkspaceChatClient(options),
		timer: setTimeout(closeEarlyChat, UNUSED_CHAT_MS),
	};
}

/** The chat opened at the click if it is this one, else a new connection. */
export function takeWorkspaceChatClient(
	options: WorkspaceChatClientOptions,
): WorkspaceChatClient {
	const client = claimEarlyChat(options) ?? createWorkspaceChatClient(options);
	mounted.set(client, options.workspaceId);
	return {
		...client,
		close() {
			mounted.delete(client);
			client.close();
		},
	};
}

function claimEarlyChat(
	options: WorkspaceChatClientOptions,
): WorkspaceChatClient | undefined {
	if (
		early?.options.workspaceId !== options.workspaceId ||
		early.options.conversationId !== options.conversationId
	)
		return;
	const { client, options: opened, timer } = early;
	clearTimeout(timer);
	early = null;
	opened.onOutputChanged = options.onOutputChanged;
	return client;
}
