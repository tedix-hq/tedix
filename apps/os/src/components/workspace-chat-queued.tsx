import { PinMessageButton } from "./workspace-chat-pins";
import { useEffect, useRef } from "react";
import { Text } from "@/components/kumo/text";
import type { ChatQueuedMessage } from "@/lib/workspace-chat-state";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { WorkspaceChatMessageFiles } from "./workspace-chat-message-files";

import { UserBubble } from "./chat-user-message";

export function SteerLabel() {
	return (
		<Text role="caption" tone="secondary">
			Steer
		</Text>
	);
}

/** Written by the person reading, so it carries no name. */
export function ownMessage(
	message: ChatQueuedMessage,
	viewerId: string | null,
) {
	return (
		message.authorKind === "person" &&
		(message.authorId === "" || message.authorId === viewerId)
	);
}

/** Messages the agent read while it worked on a turn, under the turn's first one. */
export function AddedMessages({
	messages,
	workspaceId,
	canSaveFiles,
	tediNames,
	viewerId = null,
	onEdit,
	turnId,
}: {
	/** The turn these were added to, for pinning one. */
	turnId?: string;
	/** "Edit from here" on the turn these were added to; the person's own only. */
	onEdit?: (() => void) | null;
	messages: readonly ChatQueuedMessage[] | undefined;
	tediNames: Record<string, string>;
	workspaceId: string;
	canSaveFiles: boolean;
	viewerId?: string | null;
}) {
	if (!messages?.length) return null;
	return (
		<>
			{messages.map((message) => (
				<div
					key={message.messageId}
					data-added-message-id={message.messageId}
					data-testid="workspace-chat-added-message"
				>
					{ownMessage(message, viewerId) ? null : (
						<WorkspaceChatAuthor
							id={message.authorId}
							kind={message.authorKind}
							tediNames={tediNames}
						/>
					)}
					<UserBubble
						text={message.text}
						header={<SteerLabel />}
						actions={
							turnId && message.text ? (
								<PinMessageButton
									turnId={turnId}
									part="message"
									messageId={message.messageId}
								/>
							) : null
						}
						sentAt={
							ownMessage(message, viewerId) ? Date.parse(message.at) : undefined
						}
						onEdit={ownMessage(message, viewerId) ? onEdit : null}
						editLabel="Edit from here"
						files={
							message.attachments?.length ? (
								<WorkspaceChatMessageFiles
									workspaceId={workspaceId}
									files={message.attachments}
									chat={
										message.conversationId && message.attachmentSeq
											? {
													conversationId: message.conversationId,
													seq: message.attachmentSeq,
												}
											: undefined
									}
									canSave={canSaveFiles}
								/>
							) : null
						}
					/>
					<WorkspaceChatFocusChip focus={message.focus} />
				</div>
			))}
		</>
	);
}

/**
 * Stop hands back the messages the agent had not read. The tab that sent
 * one, or pressed Stop on its turn, gets them through `restore`, once each.
 * Messages handed back earlier, or in another tab, stay out of the composer.
 */
export function useReturnedMessages(
	returned: readonly ChatQueuedMessage[],
	restore: (messages: ChatQueuedMessage[]) => void,
): { sent(messageId: string): void; stopped(turnId: string): void } {
	const sent = useRef(new Set<string>());
	const stopped = useRef(new Set<string>());
	const handled = useRef(new Set<string>());
	const latestRestore = useRef(restore);
	latestRestore.current = restore;
	useEffect(() => {
		const fresh = returned.filter(
			(message) => !handled.current.has(message.messageId),
		);
		for (const message of fresh) handled.current.add(message.messageId);
		const mine = fresh.filter(
			(message) =>
				sent.current.has(message.messageId) ||
				stopped.current.has(message.turnId),
		);
		if (mine.length) latestRestore.current(mine);
	}, [returned]);
	return useRef({
		sent: (messageId: string) => void sent.current.add(messageId),
		stopped: (turnId: string) => void stopped.current.add(turnId),
	}).current;
}
