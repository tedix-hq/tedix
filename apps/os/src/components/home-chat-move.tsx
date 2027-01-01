/**
 * Opens a chat from the older Home: copied into the person's chats, or shown
 * as it is to someone who may only read.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	chatImportCaption,
	HOME_CHAT_PROVIDER,
} from "@tedix/api-contract/schemas/chat-import";
import type { HomeConversation } from "@tedix/api-contract/schemas/kernel-conversations";
import { homeChatSections } from "@tedix/api-contract/utils/home-chat-import";
import { useEffect, useState } from "react";
import { ImportedChatReply } from "@/components/imported-chat-reply";
import { LoadError } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import type { ChatImportAddress } from "@/lib/chat-import-save";
import { germanCopy } from "@/shared/os-copy-de";
import { moveHomeChat, readHomeChat } from "@/lib/home-chat-move";
import { osQuery } from "@/lib/os-query-options";
import { absoluteTime } from "@/lib/time";

export function HomeChatMove({
	conversation,
	onMoved,
}: {
	conversation: HomeConversation;
	onMoved: (address: ChatImportAddress) => void;
}) {
	const queryClient = useQueryClient();
	const [attempt, setAttempt] = useState(0);
	const [failure, setFailure] = useState<unknown>(null);
	useEffect(() => {
		let current = true;
		setFailure(null);
		moveHomeChat(conversation).then(
			(address) => {
				void queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.conversations.listHomeCopies.key(),
				});
				if (!current) return;
				void queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.workspaces.personal.key(),
				});
				onMoved(address);
			},
			(error: unknown) => {
				if (current) setFailure(error ?? new Error("The chat was not copied."));
			},
		);
		return () => {
			current = false;
		};
	}, [conversation.id, attempt]);
	if (failure)
		return (
			<LoadError
				title={germanCopy(
					"This earlier chat couldn't be opened",
					"Dieser frühere Chat konnte nicht geöffnet werden",
				)}
				error={failure}
				help={germanCopy(
					"Tedix copies an earlier chat into your private chats the first time you open it. The earlier chat is unchanged.",
					"Tedix kopiert einen früheren Chat beim ersten Öffnen in deine privaten Chats. Der frühere Chat bleibt unverändert.",
				)}
				onRetry={() => setAttempt((count) => count + 1)}
			/>
		);
	return (
		<LoadingArea
			className="flex-1"
			label={germanCopy(
				"Copying this earlier chat into your chats",
				"Früherer Chat wird in deine Chats kopiert",
			)}
		/>
	);
}

/** A read-only member can't keep a copy, so the earlier chat is shown here. */
export function HomeChatRead({
	conversation,
}: {
	conversation: HomeConversation;
}) {
	const read = useQuery({
		queryKey: osQuery.kernelRuntime.readMessages.queryKey({
			input: { conversationId: conversation.id },
		}),
		// The same shape as one page, but every message of the chat.
		queryFn: async () => ({
			messages: await readHomeChat(conversation.id),
			nextCursor: null,
		}),
	});
	if (read.isPending)
		return (
			<LoadingArea
				className="flex-1"
				label={germanCopy("Loading chat", "Chat wird geladen")}
			/>
		);
	if (read.isError)
		return (
			<LoadError
				title={germanCopy(
					"This chat couldn't be loaded",
					"Dieser Chat konnte nicht geladen werden",
				)}
				error={read.error}
				onRetry={() => void read.refetch()}
			/>
		);
	const messages = read.data.messages.length
		? homeChatSections(conversation, read.data.messages).flatMap(
				(section) => section.messages,
			)
		: [];
	return (
		<div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
			<Text role="caption" tone="secondary">
				{germanCopy(
					"An earlier chat. You have read-only access, so it is shown here and not copied into your chats.",
					"Ein früherer Chat. Du hast nur Lesezugriff, daher wird er hier angezeigt und nicht in deine Chats kopiert.",
				)}
			</Text>
			{messages.map((message) => (
				<div key={message.source?.id} className="flex flex-col gap-1">
					<Text role="caption" tone="secondary">
						{chatImportCaption(
							HOME_CHAT_PROVIDER,
							message.role,
							message.sender,
						)}
						{message.at ? ` · ${absoluteTime(message.at)}` : null}
					</Text>
					{message.role === "user" ? (
						<p className="whitespace-pre-wrap break-words type-tedix-body">
							{message.text}
						</p>
					) : (
						<ImportedChatReply text={message.text} />
					)}
					{message.files?.map((file) => (
						<Text key={file.id} role="caption">
							[File: {file.name}]
						</Text>
					))}
				</div>
			))}
		</div>
	);
}
