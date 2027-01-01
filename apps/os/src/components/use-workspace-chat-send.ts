import { useCallback, useEffect, useRef } from "react";
import type { WorkspaceChatAttachmentInput } from "@tedix/api-contract/schemas/workspace-files";
import type { WorkspaceChatFocus } from "@tedix/api-contract/schemas/workspace-chat-focus";
import type { StartWorkspaceRun } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { ApprovalMode } from "@tedix/api-contract/schemas/workspace-agent-access";
import { useQuery } from "@tanstack/react-query";
import { chatPlanBlockReason } from "@/lib/chat-plan-gate";
import { planHasEnded } from "@/lib/plan-ended";
import { runtimeEntitlementsQueryOptions } from "@/lib/query-options/tedis";
import {
	desktopDemoChatOff,
	isLocalAiUnavailable,
	isLocalSession,
	LOCAL_AI_UNAVAILABLE,
} from "@/lib/local-inference";
import { ATTACHMENT_ONLY_TEXT } from "@/lib/workspace-chat-caption";
import {
	createWorkspaceChatClient,
	type WorkspaceChatClient,
} from "@/lib/workspace-chat-client";
import { recordChatCompare } from "@/lib/chat-compare";
import { messageAccepted } from "@/lib/workspace-chat-state";
import { toast } from "@/components/kumo/toast";
import {
	noteAskedTurn,
	receiveWorkspaceChatAsks,
	type WorkspaceChatAsk,
} from "@/lib/workspace-chat-draft-handoff";
import type {
	ChatTurn,
	PendingChatFile,
	WorkspaceChatState,
} from "@/lib/workspace-chat-state";
import { WORKSPACE_AGENT } from "./composer-recipients";

const NO_MODELS: readonly string[] = [];

/**
 * Who a send names to answer: a tedi, the workspace agent, or nobody, when
 * the workspace's default tedi answers.
 */
function answererFields(
	pinnedTediId: string | null,
	picked: string | undefined,
): { tediId?: string; answerer?: "agent" } {
	const answering = pinnedTediId ?? picked;
	if (!answering) return {};
	return answering === WORKSPACE_AGENT
		? { answerer: "agent" }
		: { tediId: answering };
}

/** Sends one message into a chat this pane does not follow. */
function sendToChat(
	createClient: typeof createWorkspaceChatClient,
	workspaceId: string,
	conversationId: string,
	message: Parameters<WorkspaceChatClient["sendTurn"]>[0],
): string {
	const client = createClient({ workspaceId, conversationId });
	const turnId = client.sendTurn(message);
	// It waits in the client until the connection opens; close after it went.
	const stop = client.subscribe(() => {
		const { state } = client.getSnapshot();
		if (!messageAccepted(state, turnId)) {
			const error = state.lastError;
			if (!error || error.code === "not_connected") return;
			toast.error(`The second answer did not start: ${error.message}`);
		}
		stop();
		client.close();
	});
	return turnId;
}

export function useWorkspaceChatSend({
	sideChatParentId,
	workspaceId,
	conversationId,
	turns,
	client,
	notePost,
	viewOnly,
	loadingRecipient,
	pinnedTediId,
	sentModelId,
	modelGone = null,
	reasoningEffort,
	extraModelIds = NO_MODELS,
	onSentToEachModel,
	createClient = createWorkspaceChatClient,
	embedded,
	onSelectConversation,
	onSendMessageReady,
}: {
	/** Further models picked for a message; each answers in a chat of its own. */
	extraModelIds?: readonly string[];
	onSentToEachModel?: () => void;
	createClient?: typeof createWorkspaceChatClient;
	workspaceId: string;
	conversationId: string | null;
	sideChatParentId?: string;
	turns: WorkspaceChatState["turns"];
	client: WorkspaceChatClient | null;
	notePost: (text: string) => void;
	viewOnly: boolean;
	loadingRecipient: boolean;
	pinnedTediId: string | null;
	sentModelId: string | undefined;
	/** Why nothing is sent until the person chooses another model. */
	modelGone?: string | null;
	reasoningEffort?: Parameters<
		WorkspaceChatClient["sendTurn"]
	>[0]["reasoningEffort"];
	embedded: boolean;
	onSelectConversation: (conversationId: string | null) => void;
	onSendMessageReady?: (send: (content: string) => void) => void;
}) {
	const local = isLocalSession();
	const plan = useQuery({
		...runtimeEntitlementsQueryOptions(),
		staleTime: 60_000,
		enabled: !local,
	});
	const planOff = local ? null : chatPlanBlockReason(plan.data);
	const planEnded = !local && planHasEnded(plan.data?.entitlement);
	const localAiOff = isLocalAiUnavailable()
		? (desktopDemoChatOff() ?? LOCAL_AI_UNAVAILABLE)
		: null;
	const chatOff =
		localAiOff ??
		(loadingRecipient ? "Loading recipient…" : (planOff ?? modelGone));
	// The message box stays open while the recipient loads: it holds the message.
	const composerOff =
		localAiOff ??
		(loadingRecipient && !planEnded ? null : planOff) ??
		modelGone;
	/** One new chat for each picked model; the pane follows the first pick. */
	const sendToEachModel = useCallback(
		(message: Parameters<WorkspaceChatClient["sendTurn"]>[0]) => {
			if (!client) return;
			if (message.backgroundTask || !extraModelIds.length)
				return client.sendTurn(message);
			// Two answers are compared side by side, so both chats are named now.
			const compared =
				extraModelIds.length === 1 && message.modelId
					? [crypto.randomUUID(), crypto.randomUUID()]
					: null;
			const others = extraModelIds.map((modelId) =>
				client.sendTurn({
					...message,
					newConversation: true,
					...(compared ? { newConversationId: compared[1] } : {}),
					alongside: true,
					modelId,
					reasoningEffort: undefined,
				}),
			);
			const first = client.sendTurn({
				...message,
				newConversation: true,
				...(compared ? { newConversationId: compared[0] } : {}),
			});
			if (compared)
				recordChatCompare(workspaceId, [
					{
						conversationId: compared[0]!,
						turnId: first,
						modelId: message.modelId!,
					},
					{
						conversationId: compared[1]!,
						turnId: others[0]!,
						modelId: extraModelIds[0]!,
					},
				]);
			onSentToEachModel?.();
			return first;
		},
		[client, extraModelIds, onSentToEachModel, workspaceId],
	);
	/** In a started chat the second model answers in a fork of it. */
	const sendToForkToo = useCallback(
		(message: Parameters<WorkspaceChatClient["sendTurn"]>[0], from: string) => {
			if (!client) return;
			const other = extraModelIds[0];
			if (!other || !message.modelId || !client.forkConversation)
				return client.sendTurn(message);
			// Asked first, so the fork ends before the new question.
			const forked = client.forkConversation(from);
			const turnId = client.sendTurn(message);
			forked.then(
				(conversationId) =>
					recordChatCompare(workspaceId, [
						{ conversationId: from, turnId, modelId: message.modelId! },
						{
							conversationId,
							turnId: sendToChat(createClient, workspaceId, conversationId, {
								...message,
								modelId: other,
								reasoningEffort: undefined,
							}),
							modelId: other,
						},
					]),
				(error: Error) =>
					toast.error(`The second answer did not start: ${error.message}`),
			);
			onSentToEachModel?.();
			return turnId;
		},
		[client, createClient, extraModelIds, onSentToEachModel, workspaceId],
	);
	const running = turns.some((turn) => turn.status === "running");
	const send = useCallback(
		(
			text: string,
			attachments?: WorkspaceChatAttachmentInput[],
			tediId?: string,
			retryOfTurnId?: string,
			files?: PendingChatFile[],
			focus?: WorkspaceChatFocus,
			backgroundTask?: StartWorkspaceRun,
			delivery?: "queue",
			/** This message only: another model than the one the chat shows. */
			modelId = sentModelId,
			initialApprovalMode?: ApprovalMode,
			withoutMemory?: boolean,
		) => {
			const trimmed =
				text.trim() || (attachments?.length ? ATTACHMENT_ONLY_TEXT : "");
			if (!trimmed || !client || viewOnly || chatOff) return;
			notePost(trimmed);
			const newChat =
				conversationId === null &&
				!retryOfTurnId &&
				!client.getConversationId();
			const asSeveral = newChat && !backgroundTask;
			const message = {
				text: trimmed,
				...(newChat && initialApprovalMode ? { initialApprovalMode } : {}),
				...(newChat && withoutMemory ? { withoutMemory: true as const } : {}),
				...(sideChatParentId ? { sideChatParentId } : {}),
				...(backgroundTask
					? { backgroundTask }
					: {
							...(retryOfTurnId ? { retryOfTurnId } : {}),
							...answererFields(pinnedTediId, tediId),
							...(modelId ? { modelId } : {}),
							...(reasoningEffort && modelId === sentModelId
								? { reasoningEffort }
								: {}),
						}),
				...(delivery ? { delivery } : {}),
				...(attachments?.length ? { attachments } : {}),
				...(files?.length ? { pendingFiles: files } : {}),
				...(focus ? { focus } : {}),
			};
			if (asSeveral) return sendToEachModel(message);
			return conversationId &&
				!retryOfTurnId &&
				!backgroundTask &&
				!delivery &&
				!running
				? sendToForkToo(message, conversationId)
				: client.sendTurn(message);
		},
		[
			sideChatParentId,
			conversationId,
			client,
			sentModelId,
			reasoningEffort,
			sendToEachModel,
			sendToForkToo,
			running,
			notePost,
			pinnedTediId,
			viewOnly,
			chatOff,
		],
	);
	// A workspace app asks the agent for the person using it: sent at once as
	// their own message, in a new conversation or the one shown here. Only the
	// workspace's own chat takes asks, never a chat with a pinned tedi.
	const takeAsk = useRef<((ask: WorkspaceChatAsk) => string) | null>(null);
	takeAsk.current =
		client && !chatOff && !viewOnly && !pinnedTediId && !embedded
			? (ask) => {
					const fresh = ask.conversation === "new" || conversationId === null;
					if (fresh) onSelectConversation(null);
					notePost(ask.text);
					return client.sendTurn({
						text: ask.text,
						...(fresh ? { newConversation: true } : {}),
						...(sentModelId ? { modelId: sentModelId } : {}),
						...(reasoningEffort ? { reasoningEffort } : {}),
						fromAppId: ask.fromAppId,
					});
				}
			: null;
	const takesAsks = takeAsk.current !== null;
	useEffect(() => {
		if (!takesAsks) return;
		return receiveWorkspaceChatAsks(workspaceId, (ask) =>
			takeAsk.current!(ask),
		);
	}, [takesAsks, workspaceId]);
	// An ask sent while a turn worked is answered by that turn.
	useEffect(() => {
		for (const turn of turns) {
			if (turn.status === "partial") continue;
			const status = {
				status:
					turn.status === "cancelled"
						? ("error" as const)
						: turn.status === "running" || turn.status === "retrying"
							? ("running" as const)
							: turn.status,
				text: turn.reply,
			};
			noteAskedTurn(turn.turnId, status);
			for (const added of turn.added ?? [])
				noteAskedTurn(added.messageId, status);
		}
	}, [turns]);
	useEffect(() => {
		if (!client || !onSendMessageReady) return;
		onSendMessageReady(send);
		return () => onSendMessageReady(() => {});
	}, [client, onSendMessageReady, send]);

	const sendNewConversation = (
		text: string,
		attachments?: WorkspaceChatAttachmentInput[],
		tediId?: string,
		files?: PendingChatFile[],
		focus?: WorkspaceChatFocus,
		backgroundTask?: StartWorkspaceRun,
		delivery?: "queue",
		initialApprovalMode?: ApprovalMode,
		withoutMemory?: boolean,
	) => {
		if (viewOnly || chatOff || !client) return undefined;
		onSelectConversation(null);
		notePost(text);
		return sendToEachModel({
			text,
			newConversation: true,
			...(initialApprovalMode ? { initialApprovalMode } : {}),
			...(withoutMemory ? { withoutMemory: true as const } : {}),
			...(sideChatParentId ? { sideChatParentId } : {}),
			...(backgroundTask
				? { backgroundTask }
				: {
						...answererFields(pinnedTediId, tediId),
						...(sentModelId ? { modelId: sentModelId } : {}),
						...(reasoningEffort ? { reasoningEffort } : {}),
					}),
			...(delivery ? { delivery } : {}),
			...(attachments?.length ? { attachments } : {}),
			...(files?.length ? { pendingFiles: files } : {}),
			...(focus ? { focus } : {}),
		});
	};

	const continueTurn = (turn: ChatTurn) =>
		void client?.sendTurn({
			text: "Continue",
			continueOfTurnId: turn.turnId,
			...answererFields(
				pinnedTediId,
				turn.respondingTediId === null
					? WORKSPACE_AGENT
					: turn.respondingTediId,
			),
			...(sentModelId ? { modelId: sentModelId } : {}),
			...(reasoningEffort ? { reasoningEffort } : {}),
		});

	return { chatOff, composerOff, send, sendNewConversation, continueTurn };
}
