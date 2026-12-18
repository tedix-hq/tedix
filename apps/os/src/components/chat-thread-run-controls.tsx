import { useMutation } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import { useCallback, useEffect, useRef } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { osDirectReadApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import {
	hasProvisionalSend,
	isUnknownSendOutcome,
	type ProvisionalSendAction,
	type ProvisionalSendMap,
	provisionalSendMessageId,
} from "@/lib/provisional-send";
import type { ChatTransportActions } from "@/lib/use-capn-chat";
import { homeRunSetQueryKey } from "@/lib/query-options/home";
import {
	type DirectReadCommand,
	type DirectReadRequest,
	parseDirectReadCommand,
} from "@/components/chat-direct-read";
import { SendFailureBanner } from "@/components/chat-message-parts";
import { type FirstSendInFlight } from "@/components/chat-polling";
import {
	type ChatContext,
	chatDraftKey,
	conversationIdForSend,
	encodeChatContext,
	invalidateHomeTranscript,
	mergeHomeMessages,
	nextIdempotencyKey,
	userMessageFromEnqueue,
} from "@/components/chat-transcript";
import type { useChatAttachments } from "./use-chat-attachments";
import type { useChatModelSelection } from "./use-chat-model-selection";
import type { useChatRunControls } from "./use-chat-run-controls";
import {
	saveRecoverableChatSend,
	FIRST_SEND_PENDING_MS,
	RECOVERED_SEND_NOTICE,
	type RecoverableChatSend,
} from "./chat-send-recovery";
import type { QueryClient } from "@tanstack/react-query";
import type { Dispatch, RefObject, SetStateAction } from "react";

export function useChatThreadSend({
	conversationId,
	workspaceId,
	context,
	includeContext,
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
	includeContext: boolean;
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
	selectedTediId: string | null;
	selectedTediName: string | null;
	tediTargetKnown: boolean;
	localAiUnavailable: boolean;
	localWorkersAi: boolean;
	isActive: boolean;
	transportActions: ChatTransportActions;
}) {
	const directReadRetryRef = useRef<DirectReadRequest | null>(null);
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
	const send = useMutation({
		mutationFn: async (
			input: RecoverableChatSend & {
				enqueueMessage: ChatTransportActions["enqueueMessage"];
			},
		) => {
			const { enqueueMessage, draftContent, ...request } = input;
			void draftContent;
			const result = enqueueMessage(request);
			// Only bootstrap has no bound conversation capability yet. A timeout
			// means unknown outcome; the same-key retry never creates a second run.
			if (conversationId !== null) return result;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				return await Promise.race([
					result,
					new Promise<never>((_resolve, reject) => {
						timer = setTimeout(
							() => reject(new Error(RECOVERED_SEND_NOTICE)),
							FIRST_SEND_PENDING_MS,
						);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		},
		onSuccess: (output, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			if (
				output.status === "failed" &&
				!output.assistantMessage &&
				unknownBootstrapKeyRef.current === variables.idempotencyKey
			) {
				// This refusal says nothing about the earlier attempt's outcome.
				const message = output.error ?? "Tedix could not confirm the message.";
				setSendError(message);
				setSendErrorUnknown(true);
				dispatchProvisional({
					type: "unknown",
					idempotencyKey: variables.idempotencyKey,
					error: message,
				});
				return;
			}
			unknownBootstrapKeyRef.current = null;
			if (
				recoveryRequestRef.current?.idempotencyKey === variables.idempotencyKey
			) {
				recoveryRequestRef.current = null;
				saveRecoverableChatSend(recoveryKey, null, variables.idempotencyKey);
			}
			setFirstSendInFlight(null);
			if (output.status === "failed" && !output.assistantMessage) {
				// A refusal without a receipt is not-sent. A persisted failure reply
				// follows normal transcript reconciliation instead of restoring a draft.
				dispatchProvisional({
					type: "rejected",
					idempotencyKey: variables.idempotencyKey,
				});
				setDraft(variables.draftContent);
				setSendError(output.error ?? "Tedix could not accept the message.");
				return;
			}
			idempotencyKeyRef.current = null;
			setSendError(null);
			setSendErrorUnknown(false);
			// The durable user row now exists (`{key}:input`) and is merged below,
			// so the provisional overlay retires here rather than waiting for the
			// reconcile pass — durable always wins, never coexists.
			dispatchProvisional({
				type: "settled",
				idempotencyKey: variables.idempotencyKey,
			});
			setNotice(
				output.status === "needs_delegation"
					? "Choose which tedi should handle this: pick one next to the model, then send again."
					: null,
			);
			try {
				// The draft was stored under the key we sent from (possibly "new").
				window.localStorage.removeItem(chatDraftKey(conversationId));
			} catch {
				// storage unavailability never blocks the send
			}
			setDraft("");
			stickToBottomRef.current = true;
			// The enqueue persisted the user turn — render it from the response.
			const delivered: HomeMessage[] = [
				userMessageFromEnqueue(output, variables.content),
			];
			if (output.assistantMessage) delivered.push(output.assistantMessage);
			setMessages(mergeHomeMessages(cacheRef.current, delivered));
			if (!output.assistantMessage && output.status !== "needs_delegation") {
				setPendingRunId(output.run.id);
			}
			queryClient.invalidateQueries({
				queryKey: homeRunSetQueryKey(output.conversationId),
			});
			if (
				conversationId === null &&
				cacheConversationRef.current !== output.conversationId
			) {
				// Keep the cache when the parent flips the route to the new id.
				cacheConversationRef.current = output.conversationId;
				dispatchProvisional({
					type: "adopt",
					conversationId: output.conversationId,
				});
				onConversationCreated?.(output.conversationId, workspaceId);
			}
		},
		onError: (error, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			if (
				cacheRef.current.has(provisionalSendMessageId(variables.idempotencyKey))
			)
				return;
			// The key is always kept: Retry re-sends it, and a same-key resend is
			// exactly-once server-side.
			const message = errorMessage(error, "The send failed.");
			setSendError(error);
			// Recorded separately from the overlay because the overlay may already
			// be gone: a durable row can land before the promise rejects.
			const outcomeUnknown =
				isUnknownSendOutcome(error) ||
				unknownBootstrapKeyRef.current === variables.idempotencyKey;
			setSendErrorUnknown(outcomeUnknown);
			if (outcomeUnknown) {
				if (
					recoveryRequestRef.current?.idempotencyKey ===
					variables.idempotencyKey
				)
					unknownBootstrapKeyRef.current = variables.idempotencyKey;
				// The kernel may hold this turn. The bubble stays — as unconfirmed,
				// never as sent — and the composer stays empty so Retry re-sends that
				// message rather than letting a second draft accumulate beside it.
				dispatchProvisional({
					type: "unknown",
					idempotencyKey: variables.idempotencyKey,
					error: message,
				});
				// Nor may a reload bring the text back as a draft: the turn usually
				// did land, and the restored draft merged with the next message.
				try {
					window.localStorage.removeItem(chatDraftKey(conversationId));
				} catch {
					// storage unavailability never blocks the send
				}
				return;
			}
			setFirstSendInFlight(null);
			if (
				recoveryRequestRef.current?.idempotencyKey === variables.idempotencyKey
			) {
				recoveryRequestRef.current = null;
				saveRecoverableChatSend(recoveryKey, null, variables.idempotencyKey);
			}
			// The server answered and refused: nothing durable will ever appear, so
			// the overlay goes and the text returns to the composer.
			dispatchProvisional({
				type: "rejected",
				idempotencyKey: variables.idempotencyKey,
			});
			setDraft(variables.draftContent);
		},
		onMutate: (variables) => {
			if (!isCurrentSend(variables.conversationId) || conversationId !== null)
				return;
			const { enqueueMessage, ...request } = variables;
			void enqueueMessage;
			recoveryRequestRef.current = request;
			saveRecoverableChatSend(recoveryKey, request);
			setFirstSendInFlight({
				conversationId: variables.conversationId,
				idempotencyKey: variables.idempotencyKey,
			});
		},
		onSettled: (_output, _error, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			// The composer is readOnly (never disabled) while sending, so focus is
			// normally retained — this refocus covers the cases where a transcript
			// data load or an error banner stole it mid-send.
			composerRef.current?.focus();
		},
	});

	const directRead = useMutation({
		mutationFn: (input: DirectReadRequest) =>
			osDirectReadApi.kernelRuntime.executeReadOnlyTool(input),
		onSuccess: (output, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			setMessages(
				mergeHomeMessages(cacheRef.current, [
					output.requestMessage,
					output.receiptMessage,
				]),
			);
			setDraft("");
			setSendError(null);
			setSendErrorUnknown(false);
			idempotencyKeyRef.current = null;
			directReadRetryRef.current = null;
			try {
				if (conversationId === null) {
					window.localStorage.removeItem(chatDraftKey(null));
				}
				window.localStorage.removeItem(chatDraftKey(variables.conversationId));
			} catch {
				// Draft persistence is best effort.
			}
			invalidateHomeTranscript(queryClient, variables.conversationId);
			setDirectReadOpen(false);
			if (conversationId === null) {
				cacheConversationRef.current = variables.conversationId;
				dispatchProvisional({
					type: "adopt",
					conversationId: variables.conversationId,
				});
				onConversationCreated?.(variables.conversationId, workspaceId);
			}
		},
		onError: (error, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			setSendError(error);
			setSendErrorUnknown(isUnknownSendOutcome(error));
		},
		onSettled: (_output, _error, variables) => {
			if (!isCurrentSend(variables.conversationId)) return;
			composerRef.current?.focus();
		},
	});

	const startDirectRead = useCallback(
		(command: DirectReadCommand) => {
			if (directRead.isPending) return;
			const targetConversationId = conversationIdForSend(
				conversationId,
				newConversationIdRef.current,
			);
			if (conversationId === null)
				newConversationIdRef.current = targetConversationId;
			const key = nextIdempotencyKey(null);
			idempotencyKeyRef.current = key;
			setSendError(null);
			stickToBottomRef.current = true;
			const request: DirectReadRequest = {
				...command,
				conversationId: targetConversationId,
				idempotencyKey: key,
				...(organizationId ? { organizationId } : {}),
			};
			directReadRetryRef.current = request;
			directRead.mutate(request);
		},
		[conversationId, directRead, organizationId],
	);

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
			if (localAiUnavailable && !parseDirectReadCommand(content)) return;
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
			const directCommand =
				attachments.length === 0 && !offeredWorkflowSlug
					? parseDirectReadCommand(content)
					: null;
			const contextualContent =
				context && includeContext && !offeredWorkflowSlug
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
							attachments: attachments.map(({ previewUrl, ...attachment }) => {
								void previewUrl;
								return attachment;
							}),
							metadata:
								context && includeContext
									? { chatContext: context }
									: undefined,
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
			includeContext,
			selectedModelRef,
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
				!tediTargetKnown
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

	/** Replay the exact direct-read request and key. The server's request-event
	 * insert is the execution fence, so a transport retry returns the durable
	 * receipt without invoking the provider a second time. */
	const retryDirectRead = useCallback(() => {
		const request = directReadRetryRef.current;
		if (!request || directRead.isPending) return;
		setSendError(null);
		setSendErrorUnknown(false);
		directRead.mutate(request);
	}, [directRead]);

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

export function ChatThreadRunNotices({
	runControls,
	notice,
	sendError,
	sendErrorUnknown,
	provisional,
	idempotencyKeyRef,
	sendControls,
	firstSendInFlight,
	transcript,
}: {
	runControls: ReturnType<typeof useChatRunControls>;
	notice: string | null;
	sendError: unknown;
	sendErrorUnknown: boolean;
	provisional: ProvisionalSendMap;
	idempotencyKeyRef: RefObject<string | null>;
	sendControls: ReturnType<typeof useChatThreadSend>;
	firstSendInFlight: FirstSendInFlight | null;
	transcript: { isFetching: boolean; refetch: () => unknown };
}) {
	const { steeringError } = runControls;
	const { send, directRead, directReadRetryRef, retryDirectRead, retrySend } =
		sendControls;
	// An overlay for this key is still on screen, so the composer must not also
	// hold the text — Retry re-sends the bubble, not a second draft.
	const sendHeldProvisionally = hasProvisionalSend(
		provisional,
		idempotencyKeyRef.current,
	);
	// The overlay is the usual evidence that an outcome is unknown, but it is
	// retired the moment the durable row lands — and the enqueue promise can
	// reject after that (the common flake shape). Without this the banner
	// claimed "Message not sent" while the message sat durably on screen, and
	// promised a held draft next to an empty composer. Classify from the error
	// itself, which stays true whichever order those two events arrive in.
	const sendOutcomeUnknown = sendHeldProvisionally || sendErrorUnknown;
	return (
		<>
			{steeringError ? (
				<Alert variant="destructive">
					<AlertTitle>Message kept</AlertTitle>
					<AlertDescription>{steeringError}</AlertDescription>
				</Alert>
			) : null}
			{notice ? (
				<Alert variant="info">
					<AlertTitle>Delegation choice needed</AlertTitle>
					<AlertDescription>{notice}</AlertDescription>
				</Alert>
			) : null}
			{sendError ? (
				<SendFailureBanner
					error={sendError}
					// The banner's claim is read off the same overlay the transcript
					// renders, so the two can never disagree about whether the outcome
					// is unknown.
					outcomeUnknown={sendOutcomeUnknown}
					draftHeld={sendHeldProvisionally}
					retrying={send.isPending || directRead.isPending}
					onRetry={directReadRetryRef.current ? retryDirectRead : retrySend}
				/>
			) : null}
			{firstSendInFlight && sendErrorUnknown ? (
				<Button
					size="sm"
					variant="outline"
					className="min-h-11 self-start"
					disabled={transcript.isFetching}
					onClick={() => void transcript.refetch()}
				>
					{transcript.isFetching ? "Checking status…" : "Check status"}
				</Button>
			) : null}
		</>
	);
}
