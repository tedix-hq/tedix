import { type QueryClient, useMutation } from "@tanstack/react-query";
import type { HomeMessage } from "@tedix/api-contract/schemas/kernel-conversations";
import {
	type Dispatch,
	type RefObject,
	type SetStateAction,
	useCallback,
	useRef,
} from "react";
import { osDirectReadApi } from "@/lib/api";
import {
	isUnknownSendOutcome,
	type ProvisionalSendAction,
} from "@/lib/provisional-send";
import type {
	DirectReadCommand,
	DirectReadRequest,
} from "@/components/chat-direct-read";
import {
	chatDraftKey,
	conversationIdForSend,
	invalidateHomeTranscript,
	mergeHomeMessages,
	nextIdempotencyKey,
} from "@/components/chat-transcript";

export function useChatDirectRead({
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
}: {
	conversationId: string | null;
	workspaceId: string | undefined;
	organizationId: string | undefined;
	onConversationCreated:
		| ((conversationId: string, workspaceId?: string) => void)
		| undefined;
	queryClient: QueryClient;
	isCurrentSend: (target: string) => boolean;
	cacheRef: RefObject<Map<string, HomeMessage>>;
	cacheConversationRef: RefObject<string | null>;
	newConversationIdRef: RefObject<string | null>;
	idempotencyKeyRef: RefObject<string | null>;
	stickToBottomRef: RefObject<boolean>;
	composerRef: RefObject<HTMLTextAreaElement | null>;
	setMessages: Dispatch<SetStateAction<HomeMessage[]>>;
	setDraft: Dispatch<SetStateAction<string>>;
	setSendError: Dispatch<SetStateAction<unknown>>;
	setSendErrorUnknown: Dispatch<SetStateAction<boolean>>;
	setDirectReadOpen: Dispatch<SetStateAction<boolean>>;
	dispatchProvisional: (action: ProvisionalSendAction) => void;
}) {
	const directReadRetryRef = useRef<DirectReadRequest | null>(null);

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

	return { directRead, directReadRetryRef, startDirectRead, retryDirectRead };
}
