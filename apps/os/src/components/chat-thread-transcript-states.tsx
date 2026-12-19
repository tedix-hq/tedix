import type { UseQueryResult } from "@tanstack/react-query";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Skeleton } from "@/components/kumo/skeleton";
import { ChatStarterPrompts } from "@/components/chat-message-parts";
import {
	ChatErrorLine,
	chatErrorCategory,
	chatErrorReference,
} from "@/components/chat-structured-content";

/** What the transcript shows before it has rows: the new-chat prompt, the
 * loading skeleton, a load error, or an empty conversation. */
export function ChatThreadTranscriptStates({
	conversationId,
	hasContent,
	hasMessages,
	showTranscriptSkeleton,
	transcript,
	updateDraft,
}: {
	conversationId: string | null;
	hasContent: boolean;
	hasMessages: boolean;
	showTranscriptSkeleton: boolean;
	transcript: Pick<
		UseQueryResult,
		"error" | "isError" | "isFetching" | "isSuccess" | "refetch"
	>;
	updateDraft: (value: string) => void;
}) {
	return (
		<>
			{conversationId === null && !hasContent ? (
				<Empty appearance="inline">
					<EmptyHeader className="w-full max-w-none">
						<EmptyTitle>What can I help with?</EmptyTitle>
						<EmptyDescription>
							Ask a question, or ask for a doc, sheet or deck.
						</EmptyDescription>
						<ChatStarterPrompts onChoose={updateDraft} />
					</EmptyHeader>
				</Empty>
			) : null}
			{showTranscriptSkeleton ? (
				<div className="grid gap-2" aria-hidden>
					<Skeleton className="h-14 w-2/3" />
					<Skeleton className="ml-auto h-14 w-2/3" />
					<Skeleton className="h-14 w-2/3" />
				</div>
			) : null}
			{conversationId !== null && transcript.isError && !hasMessages ? (
				<ChatErrorLine
					message="Couldn't load this conversation."
					category={chatErrorCategory(transcript.error)}
					referenceId={chatErrorReference(transcript.error)}
					onRetry={() => {
						void transcript.refetch();
					}}
					retrying={transcript.isFetching}
				/>
			) : null}
			{conversationId !== null && transcript.isSuccess && !hasContent ? (
				<Empty appearance="inline">
					<EmptyHeader className="w-full max-w-none">
						<EmptyTitle>No messages yet</EmptyTitle>
						<EmptyDescription>
							Type a message below to get started.
						</EmptyDescription>
						<ChatStarterPrompts onChoose={updateDraft} />
					</EmptyHeader>
				</Empty>
			) : null}
		</>
	);
}
