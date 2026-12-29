import {
	useEffect,
	useLayoutEffect,
	useReducer,
	useRef,
	useSyncExternalStore,
} from "react";
import type {
	WorkspaceChatClient,
	WorkspaceChatClientOptions,
	WorkspaceChatSnapshot,
} from "./workspace-chat-client";
import { takeWorkspaceChatClient } from "./workspace-chat-early";
import { initialWorkspaceChatState } from "./workspace-chat-state";

export type WorkspaceChatHandle = {
	snapshot: WorkspaceChatSnapshot;
	client: WorkspaceChatClient | null;
};

export function isConversationListLoading({
	state,
	connection,
}: WorkspaceChatSnapshot) {
	return (
		!state.conversationsLoaded &&
		connection.phase !== "unavailable" &&
		connection.phase !== "closed"
	);
}

const IDLE: WorkspaceChatSnapshot = {
	state: initialWorkspaceChatState(null),
	connection: { phase: "connecting", attempt: 0 },
	catchingUp: true,
};

const noSubscribe = () => () => {};
const idle = () => IDLE;

/**
 * Reuse a ready workspace socket when the pane changes conversation. When the
 * first turn assigns a conversation, the socket already follows it.
 */
export function useWorkspaceChat(
	workspaceId: string,
	conversationId: string | null,
	createClient: (
		options: WorkspaceChatClientOptions,
	) => WorkspaceChatClient = takeWorkspaceChatClient,
	onOutputChanged?: (tool?: string) => void,
): WorkspaceChatHandle {
	const outputChanged = useRef(onOutputChanged);
	outputChanged.current = onOutputChanged;
	const live = useRef<{
		workspaceId: string;
		conversationId: string | null;
		client: WorkspaceChatClient;
	} | null>(null);
	const [, rerender] = useReducer((count: number) => count + 1, 0);
	// Before paint, so moving between chats never shows an empty one.
	useLayoutEffect(() => {
		const previous = live.current;
		if (
			previous &&
			previous.workspaceId === workspaceId &&
			previous.client.getSnapshot().connection.phase !== "closed"
		) {
			if (previous.client.getConversationId() === conversationId) {
				previous.conversationId = conversationId;
				return;
			}
			if (previous.client.selectConversation?.(conversationId)) {
				previous.conversationId = conversationId;
				rerender();
				return;
			}
		}
		previous?.client.close();
		live.current = {
			workspaceId,
			conversationId,
			client: createClient({
				workspaceId,
				conversationId,
				onOutputChanged: (tool) => outputChanged.current?.(tool),
			}),
		};
		rerender();
	}, [workspaceId, conversationId, createClient]);
	useEffect(
		() => () => {
			live.current?.client.close();
			live.current = null;
		},
		[],
	);
	const current = live.current;
	const client =
		current?.workspaceId === workspaceId &&
		(current.conversationId === conversationId ||
			current.client.getConversationId() === conversationId)
			? current.client
			: null;
	const snapshot = useSyncExternalStore(
		client?.subscribe ?? noSubscribe,
		client?.getSnapshot ?? idle,
		client?.getSnapshot ?? idle,
	);
	return { snapshot, client };
}
