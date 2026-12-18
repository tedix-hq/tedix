import type { RefObject } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import {
	hasProvisionalSend,
	type ProvisionalSendMap,
} from "@/lib/provisional-send";
import { SendFailureBanner } from "./chat-message-parts";
import type { FirstSendInFlight } from "./chat-polling";
import type { useChatRunControls } from "./use-chat-run-controls";
import type { useChatThreadSend } from "./use-chat-thread-send";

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
