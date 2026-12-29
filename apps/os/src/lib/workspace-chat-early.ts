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
	if (
		early?.options.workspaceId !== options.workspaceId ||
		early.options.conversationId !== options.conversationId
	)
		return createWorkspaceChatClient(options);
	const { client, options: opened, timer } = early;
	clearTimeout(timer);
	early = null;
	opened.onOutputChanged = options.onOutputChanged;
	return client;
}
