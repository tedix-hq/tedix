import type { QueryClient } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
	useEffect,
} from "react";
import type { ProvisionalSendAction } from "@/lib/provisional-send";
import type { ChatTransportActions } from "@/lib/use-chat-transport";
import { toast } from "@/components/kumo/toast";
import { directReadIntent } from "@/components/chat-direct-read";
import type { FirstSendInFlight } from "@/components/chat-polling";
import {
	type ChatContext,
	chatDraftKey,
	conversationIdForSend,
	encodeChatContext,
	nextIdempotencyKey,
} from "@/components/chat-transcript";
import type { RecoverableChatSend } from "./chat-send-recovery";
import { useChatDirectRead } from "./use-chat-direct-read";
import { useChatSendMutation } from "./use-chat-send-mutation";
import type { useChatAttachments } from "./use-chat-attachments";
import type { useChatModelSelection } from "./use-chat-model-selection";
import type { useChatRunControls } from "./use-chat-run-controls";

export function useChatThreadSend({
	conversationId,
	workspaceId,
	context,
	organizationId,
	onConversationCreated,
	onSendStarted,
	onSendMessageReady,
	queryClient,
	isCurrentSend,
	recoveryKey,
	cacheRef,
	cacheConversationRef,
	newConversationIdRef,
	idempotencyKeyRef,
	unknownBootstrapKeyRef,
	recoveryRequestRef,
	stickToBottomRef,
	composerRef,
	setMessages,
	setDraft,
	setSendError,
	setSendErrorUnknown,
	setNotice,
	setFirstSendInFlight,
	setPendingRunId,
	setDirectReadOpen,
	dispatchProvisional,
	attachmentDraft,
	runControls,
	selectedModelRef,
	modelGone,
	selectedTediId,
	selectedTediName,
	tediTargetKnown,
	localAiUnavailable,
	localWorkersAi,
	isActive,
	transportActions,
}: {
	conversationId: string | null;
	workspaceId: string | undefined;
	context: ChatContext | undefined;
	organizationId: string | undefined;
	onConversationCreated:
		| ((conversationId: string, workspaceId?: string) => void)
		| undefined;
	onSendStarted: (() => void) | undefined;
	onSendMessageReady: ((send: (content: string) => void) => void) | undefined;
	queryClient: QueryClient;
	isCurrentSend: (target: string) => boolean;
	recoveryKey: string;
	cacheRef: RefObject<Map<string, HomeMessage>>;
	cacheConversationRef: RefObject<string | null>;
	newConversationIdRef: RefObject<string | null>;
	idempotencyKeyRef: RefObject<string | null>;
	unknownBootstrapKeyRef: RefObject<string | null>;
	recoveryRequestRef: RefObject<RecoverableChatSend | null>;
	stickToBottomRef: RefObject<boolean>;
	composerRef: RefObject<HTMLTextAreaElement | null>;
	setMessages: Dispatch<SetStateAction<HomeMessage[]>>;
	setDraft: Dispatch<SetStateAction<string>>;
	setSendError: Dispatch<SetStateAction<unknown>>;
	setSendErrorUnknown: Dispatch<SetStateAction<boolean>>;
	setNotice: Dispatch<SetStateAction<string | null>>;
	setFirstSendInFlight: Dispatch<SetStateAction<FirstSendInFlight | null>>;
	setPendingRunId: Dispatch<SetStateAction<string | null>>;
	setDirectReadOpen: Dispatch<SetStateAction<boolean>>;
	dispatchProvisional: (action: ProvisionalSendAction) => void;
	attachmentDraft: ReturnType<typeof useChatAttachments>;
	runControls: ReturnType<typeof useChatRunControls>;
	selectedModelRef: ReturnType<
		typeof useChatModelSelection
	>["selectedModelRef"];
	/** The chat's own model is gone; the person must choose before a send. */
	modelGone: boolean;
	selectedTediId: string | null;
	selectedTediName: string | null;
	tediTargetKnown: boolean;
	localAiUnavailable: boolean;
	localWorkersAi: boolean;
	isActive: boolean;
	transportActions: ChatTransportActions;
}) {
	const {
		attachments,
		preparingAttachments,
		blockedByAttachedImage,
		setAttachments,
	} = attachmentDraft;
	const {
		steer,
		cancelRun,
		steeringRunId,
		steeringRequestRef,
		setSteeringError,
	} = runControls;
	const send = useChatSendMutation({
		conversationId,
		workspaceId,
		onConversationCreated,
		queryClient,
		isCurrentSend,
		recoveryKey,
		cacheRef,
		cacheConversationRef,
		idempotencyKeyRef,
		unknownBootstrapKeyRef,
		recoveryRequestRef,
		stickToBottomRef,
		composerRef,
		setMessages,
		setDraft,
		setSendError,
		setSendErrorUnknown,
		setNotice,
		setFirstSendInFlight,
		setPendingRunId,
		dispatchProvisional,
	});
	const { directRead, directReadRetryRef, startDirectRead, retryDirectRead } =
		useChatDirectRead({
			conversationId,
			workspaceId,
			organizationId,
			onConversationCreated,
			queryClient,
			isCurrentSend,
			cacheRef,
			cacheConversationRef,
			newConversationIdRef,
			idempotencyKeyRef,
			stickToBottomRef,
			composerRef,
			setMessages,
			setDraft,
			setSendError,
			setSendErrorUnknown,
			setDirectReadOpen,
			dispatchProvisional,
		});

	/**
	 * Each composer submission gets a new key; Retry replays the original request.
	 * The draft leaves the textarea immediately —
	 * the provisional bubble now holds it. New-thread requests are saved with
	 * their key before sending, so reload restores recovery rather than a new draft.
	 */
	const startSend = useCallback(
		// `offeredWorkflowSlug` is set only by the Start button on a workflow
		// offer: that send goes to Home on its own, leaving the draft, the
		// attachments and the picked tedi as they are.
		async (content: string, offeredWorkflowSlug?: string) => {
			const directCommand = directReadIntent(content, attachments.length > 0);
			if (typeof directCommand === "string") {
				toast.error(directCommand);
				return;
			}
			if ((localAiUnavailable || modelGone) && !directCommand) return;
			if (
				(!content.trim() && attachments.length === 0) ||
				preparingAttachments ||
				(conversationId === null && recoveryRequestRef.current !== null) ||
				send.isPending ||
				steer.isPending ||
				cancelRun.isPending ||
				directRead.isPending ||
				// Enter bypasses the disabled submit button; the gate cannot.
				blockedByAttachedImage ||
				// The conversation's tedi is not known yet; Home must not get this.
				!tediTargetKnown
			)
				return;
			const contextualContent =
				context && !offeredWorkflowSlug
					? encodeChatContext(context, content)
					: content;
			const targetConversationId = conversationIdForSend(
				conversationId,
				newConversationIdRef.current,
			);
			if (conversationId === null) {
				newConversationIdRef.current = targetConversationId;
			}
			const key = nextIdempotencyKey(null);
			idempotencyKeyRef.current = key;
			if (directCommand) {
				idempotencyKeyRef.current = null;
				startDirectRead(directCommand);
				return;
			}
			const priorSteering = steeringRequestRef.current;
			const targetRun =
				priorSteering?.content === content
					? priorSteering.runId
					: steeringRunId;
			if (targetRun && !offeredWorkflowSlug) {
				if (attachments.length) {
					setSteeringError(
						"Steering accepts text. Keep these attachments for your next message.",
					);
					return;
				}
				const request =
					priorSteering?.runId === targetRun &&
					priorSteering.content === content
						? priorSteering
						: {
								runId: targetRun,
								content,
								idempotencyKey: crypto.randomUUID(),
							};
				steeringRequestRef.current = request;
				setSteeringError(null);
				steer.mutate({ ...request, conversationId: targetConversationId });
				return;
			}
			directReadRetryRef.current = null;
			setSendError(null);
			setSendErrorUnknown(false);
			const provisionalAction = {
				type: "send",
				idempotencyKey: key,
				content: contextualContent,
				conversationId: targetConversationId,
				at: new Date().toISOString(),
			} as const;
			dispatchProvisional(provisionalAction);
			if (!offeredWorkflowSlug) {
				setDraft("");
				if (conversationId === null) {
					// Every new chat reads the same saved draft. The bubble holds this
					// text now; left saved, it would reappear in the next new chat.
					try {
						window.localStorage.removeItem(chatDraftKey(null));
					} catch {
						// Draft storage is optional.
					}
				}
			}
			onSendStarted?.();
			stickToBottomRef.current = true;
			send.mutate({
				enqueueMessage: transportActions.enqueueMessage,
				draftContent: content,
				content: contextualContent,
				conversationId: targetConversationId,
				idempotencyKey: key,
				...(offeredWorkflowSlug
					? { startOfferedWorkflow: offeredWorkflowSlug }
					: {
							attachments: attachments.map(({ id, file, ...attachment }) => {
								void id;
								void file;
								return attachment;
							}),
							metadata: context ? { chatContext: context } : undefined,
							// A tedi that left the active roster falls back to Home.
							delegateToTediId:
								selectedTediId && selectedTediName ? selectedTediId : undefined,
						}),
				modelRef: localWorkersAi ? undefined : (selectedModelRef ?? undefined),
			});
			if (!offeredWorkflowSlug) setAttachments([]);
		},
		[
			attachments,
			preparingAttachments,
			localAiUnavailable,
			localWorkersAi,
			blockedByAttachedImage,
			context,
			conversationId,
			dispatchProvisional,
			selectedModelRef,
			modelGone,
			selectedTediId,
			selectedTediName,
			tediTargetKnown,
			directRead,
			onSendStarted,
			startDirectRead,
			steeringRunId,
			steer,
			cancelRun.isPending,
			transportActions,
			send,
			workspaceId,
		],
	);

	/** Re-send the user message before the latest answer (text and attachments,
	 * already context-encoded) as a new turn through the normal send path. */
	const regenerate = useCallback(
		(userMessage: {
			content: string;
			attachments?: HomeMessage["attachments"];
		}) => {
			if (
				conversationId === null ||
				isActive ||
				send.isPending ||
				steer.isPending ||
				cancelRun.isPending ||
				directRead.isPending ||
				!tediTargetKnown ||
				modelGone
			)
				return;
			const key = nextIdempotencyKey(null);
			idempotencyKeyRef.current = key;
			directReadRetryRef.current = null;
			setSendError(null);
			setSendErrorUnknown(false);
			dispatchProvisional({
				type: "send",
				idempotencyKey: key,
				content: userMessage.content,
				conversationId,
				at: new Date().toISOString(),
			});
			onSendStarted?.();
			stickToBottomRef.current = true;
			send.mutate({
				enqueueMessage: transportActions.enqueueMessage,
				draftContent: userMessage.content,
				content: userMessage.content,
				conversationId,
				idempotencyKey: key,
				attachments: userMessage.attachments,
				delegateToTediId:
					selectedTediId && selectedTediName ? selectedTediId : undefined,
				modelRef: localWorkersAi ? undefined : (selectedModelRef ?? undefined),
			});
		},
		[
			cancelRun.isPending,
			conversationId,
			directRead.isPending,
			dispatchProvisional,
			isActive,
			localWorkersAi,
			onSendStarted,
			selectedModelRef,
			modelGone,
			selectedTediId,
			selectedTediName,
			send,
			steer.isPending,
			tediTargetKnown,
			transportActions.enqueueMessage,
		],
	);

	useEffect(() => {
		if (!onSendMessageReady) return;
		onSendMessageReady((content) => {
			void startSend(content);
		});
		return () => onSendMessageReady(() => {});
	}, [onSendMessageReady, startSend]);

	/** Re-send the same key with the same text — never a second message. */
	const retrySend = useCallback(() => {
		const key = idempotencyKeyRef.current;
		const request =
			send.variables ??
			(recoveryRequestRef.current
				? {
						...recoveryRequestRef.current,
						enqueueMessage: transportActions.enqueueMessage,
					}
				: null);
		if (!request || request.idempotencyKey !== key || send.isPending) return;
		setSendError(null);
		setSendErrorUnknown(false);
		dispatchProvisional({
			type: "send",
			idempotencyKey: request.idempotencyKey,
			content: request.content,
			conversationId: request.conversationId,
			at: new Date().toISOString(),
		});
		// Replay the complete request, including attachments and context. Passing
		// encoded text through startSend encodes it twice and loses attachments.
		send.mutate(request);
	}, [dispatchProvisional, send, transportActions.enqueueMessage]);

	return {
		send,
		directRead,
		directReadRetryRef,
		startDirectRead,
		startSend,
		regenerate,
		retrySend,
		retryDirectRead,
	};
}
