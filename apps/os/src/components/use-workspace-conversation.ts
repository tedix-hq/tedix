import { useCallback, useContext, useEffect, useMemo, useRef } from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
	appEditRequestFrom,
	publishPendingAppEdits,
} from "@/lib/app-edit-approval";
import { osQueryKeys } from "@/lib/os-query-options";
import {
	userPreferencesQueryOptions,
	userProfileQueryOptions,
} from "@/lib/query-options/admin";
import { refreshUnread } from "@/lib/workspace-unread";
import type { WorkspaceChatStateChange } from "@tedix/api-contract/schemas/workspace-chat-state";
import { withChatStates } from "@/lib/chat-state";
import { removeRecentWorkspaceChat } from "@/lib/recent-workspace-chats-cache";
import {
	isConversationListLoading,
	useWorkspaceChat,
} from "@/lib/use-workspace-chat";
import { WorkActorDirectoryContext } from "./work-actor-avatar";
import { mentionedPeople, notifyChatPosted } from "@/lib/workspace-chat-notify";
import type { ConversationSummary } from "@/lib/workspace-chat-protocol";
import type {
	ConversationChange,
	WorkspaceChatClient,
	createWorkspaceChatClient,
} from "@/lib/workspace-chat-client";
import {
	activeTurn,
	pendingApproval,
	waitingForDecision,
} from "@/lib/workspace-chat-selectors";
import { chatIsMoving } from "@/lib/chat-move";

export function useWorkspaceConversation({
	workspaceId,
	conversationId,
	createClient,
	viewOnly,
	onConversations,
	onConversationCreated,
	onSelectConversation,
	onLeftDeletedChat,
	onActivity,
}: {
	workspaceId: string;
	conversationId: string | null;
	createClient?: typeof createWorkspaceChatClient;
	viewOnly: boolean;
	onConversations?: (conversations: readonly ConversationSummary[]) => void;
	onConversationCreated?: (conversationId: string) => void;
	onSelectConversation: (conversationId: string | null) => void;
	onLeftDeletedChat: () => void;
	onActivity?: () => void;
}) {
	const queryClient = useQueryClient();
	const onOutputChanged = useCallback(
		(tool?: string) => {
			if (!tool || tool.startsWith("settings."))
				for (const { queryKey } of [
					userPreferencesQueryOptions(),
					userProfileQueryOptions(),
				])
					void queryClient.invalidateQueries({ queryKey });
			if (tool?.startsWith("settings.")) return;
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() });
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.gadgets() });
			void queryClient.invalidateQueries({ queryKey: osQueryKeys.resources() });
		},
		[queryClient],
	);
	const { snapshot, client } = useWorkspaceChat(
		workspaceId,
		conversationId,
		createClient,
		onOutputChanged,
	);
	const { state, connection, catchingUp, remembered = false } = snapshot;
	const loadingConversations = isConversationListLoading(snapshot);
	useEffect(() => {
		if (!loadingConversations)
			onConversations?.(withChatStates(state.conversations, state.chatStates));
	}, [
		loadingConversations,
		onConversations,
		state.conversations,
		state.chatStates,
	]);
	// Opening a chat reads it: once per visit, so marking the open chat unread
	// keeps the mark until it is opened again.
	const readVisit = useRef<string | null>(null);
	const running = activeTurn(state);
	const approval = pendingApproval(running);
	// Approvals from across the workspace sit above the composer. Staged
	// changes stay on their conversation's review card.
	const waiting = waitingForDecision(state);
	const connected = connection.phase === "open";
	useEffect(() => {
		if (!connected || catchingUp || readVisit.current === conversationId)
			return;
		readVisit.current = conversationId;
		if (
			state.chatStates.some(
				(row) => row.conversationId === conversationId && row.unreadAt,
			)
		)
			client?.changeConversation({
				type: "set_chat_state",
				conversationId: conversationId!,
				change: { unread: false },
			});
	}, [client, connected, catchingUp, conversationId, state.chatStates]);
	useEffect(() => {
		const edits = state.turns.flatMap((turn) =>
			turn.approvals.flatMap((item) => {
				const request = appEditRequestFrom(item.input);
				return request && item.decision === null && !item.execution
					? [
							{
								...request,
								workspaceId,
								approvalId: item.approvalId,
								decide: (decision: "approve" | "deny") =>
									client?.decideApproval(item.approvalId, decision),
							},
						]
					: [];
			}),
		);
		publishPendingAppEdits(edits);
		return () => publishPendingAppEdits([]);
	}, [state.turns, client, workspaceId]);

	// Tell the page when the conversation moves, so unread state is re-read
	// once per turn rather than on every streamed word.
	const activity = `${state.conversationId ?? ""}:${state.turns.length}:${running ? "running" : "idle"}:${approval ? "asking" : ""}`;
	const lastActivity = useRef<string | null>(null);
	// Once a post has a conversation, notify the people it mentions or who took part.
	const directory = useContext(WorkActorDirectoryContext);
	const postedMentions = useRef<string[] | null>(null);
	const notePost = useCallback(
		(text: string) => {
			const people: Array<[string, string]> = [];
			for (const [key, profile] of directory)
				if (key.startsWith("user:") && profile.name)
					people.push([key.slice("user:".length), profile.name]);
			postedMentions.current = mentionedPeople(text, people);
		},
		[directory],
	);
	const activeConversation = state.conversationId;
	useEffect(() => {
		if (!activeConversation || postedMentions.current === null) return;
		notifyChatPosted({
			workspaceId,
			conversationId: activeConversation,
			mentionedUserIds: postedMentions.current,
		});
		postedMentions.current = null;
	}, [activity, activeConversation, workspaceId]);
	useEffect(() => {
		if (catchingUp) return;
		const previous = lastActivity.current;
		lastActivity.current = activity;
		if (previous !== null && previous !== activity) onActivity?.();
	}, [activity, catchingUp, onActivity]);
	// The object names the conversation on the first accepted turn.
	const announced = useRef<string | null>(null);
	useEffect(() => {
		const assigned = client?.getConversationId() ?? null;
		if (
			conversationId === null &&
			assigned !== null &&
			announced.current !== assigned
		) {
			announced.current = assigned;
			onConversationCreated?.(assigned);
		}
	}, [client, conversationId, onConversationCreated, state.conversationId]);
	const currentConversation = state.conversations.find(
		(conversation) => conversation.id === conversationId,
	);
	const title = currentConversation?.title ?? null;
	const changeConversation = useMemo(
		() =>
			client && connected && !viewOnly
				? (change: ConversationChange) => {
						client.changeConversation(change);
						// A deleted chat's unread replies stop counting.
						if (change.type === "delete_conversation")
							refreshUnread(queryClient);
					}
				: null,
		[client, connected, queryClient, viewOnly],
	);
	// Someone who may only view still keeps their own snooze and unread marks.
	const changeChatState = useMemo(
		() =>
			client && connected
				? (id: string, change: WorkspaceChatStateChange) =>
						client.changeConversation({
							type: "set_chat_state",
							conversationId: id,
							change,
						})
				: null,
		[client, connected],
	);
	// The open conversation was deleted, here or by someone else.
	const deleted = state.lastError?.code === "conversation_deleted";
	const leftDeleted = useRef<WorkspaceChatClient | null>(null);
	useEffect(() => {
		if (!deleted || leftDeleted.current === client) return;
		if (conversationId) {
			if (chatIsMoving(workspaceId, conversationId)) return;
			removeRecentWorkspaceChat(queryClient, workspaceId, conversationId);
		}
		leftDeleted.current = client;
		onSelectConversation(null);
		onLeftDeletedChat();
	}, [
		deleted,
		client,
		conversationId,
		workspaceId,
		queryClient,
		onSelectConversation,
		onLeftDeletedChat,
	]);

	return {
		state:
			deleted && conversationId && chatIsMoving(workspaceId, conversationId)
				? { ...state, lastError: null }
				: state,
		client,
		connection,
		catchingUp,
		remembered,
		notePost,
		running,
		waiting,
		connected,
		currentConversation,
		title,
		changeConversation,
		changeChatState,
		loadingConversations,
	};
}
