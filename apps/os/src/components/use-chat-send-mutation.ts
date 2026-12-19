import { type QueryClient, useMutation } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import type { Dispatch, RefObject, SetStateAction } from "react";
import { errorMessage } from "@/lib/orpc-error";
import {
	isUnknownSendOutcome,
	type ProvisionalSendAction,
	provisionalSendMessageId,
} from "@/lib/provisional-send";
import type { ChatTransportActions } from "@/lib/use-chat-transport";
import { homeRunSetQueryKey } from "@/lib/query-options/home";
import type { FirstSendInFlight } from "@/components/chat-polling";
import {
	chatDraftKey,
	mergeHomeMessages,
	userMessageFromEnqueue,
} from "@/components/chat-transcript";
import {
	saveRecoverableChatSend,
	FIRST_SEND_PENDING_MS,
	RECOVERED_SEND_NOTICE,
	type RecoverableChatSend,
} from "./chat-send-recovery";

export function useChatSendMutation({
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
}: {
	conversationId: string | null;
	workspaceId: string | undefined;
	onConversationCreated:
		| ((conversationId: string, workspaceId?: string) => void)
		| undefined;
	queryClient: QueryClient;
	isCurrentSend: (target: string) => boolean;
	recoveryKey: string;
	cacheRef: RefObject<Map<string, HomeMessage>>;
	cacheConversationRef: RefObject<string | null>;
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
	dispatchProvisional: (action: ProvisionalSendAction) => void;
}) {
	return useMutation({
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
}
