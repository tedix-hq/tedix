import type { UseQueryResult } from "@tanstack/react-query";
import { germanCopy } from "@/shared/os-copy-de";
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
						<EmptyTitle>
							{germanCopy("What can I help with?", "Wobei kann ich helfen?")}
						</EmptyTitle>
						<EmptyDescription>
							{germanCopy(
								"Ask a question, or ask for a doc, sheet, deck or app.",
								"Stelle eine Frage oder bitte um ein Dokument, eine Tabelle, eine Präsentation oder eine App.",
							)}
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
					message="Couldn't load this chat."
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
						<EmptyTitle>
							{germanCopy("No messages yet", "Noch keine Nachrichten")}
						</EmptyTitle>
						<EmptyDescription>
							{germanCopy(
								"Type a message below to get started.",
								"Schreib unten eine Nachricht, um loszulegen.",
							)}
						</EmptyDescription>
						<ChatStarterPrompts onChoose={updateDraft} />
					</EmptyHeader>
				</Empty>
			) : null}
		</>
	);
}
