import { PencilSimple, PaperPlaneRight, X } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { WithTooltip } from "@/components/kumo/tooltip";
import type { QueuedMessageChange } from "@/lib/workspace-chat-protocol";
import type { ChatQueuedMessage } from "@/lib/workspace-chat-state";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { WorkspaceChatMessageFiles } from "./workspace-chat-message-files";

import { UserBubble } from "./workspace-chat-user-message";

function ownMessage(message: ChatQueuedMessage, viewerId: string | null) {
	return (
		message.authorKind === "person" &&
		(message.authorId === "" || message.authorId === viewerId)
	);
}

/**
 * Messages sent while the agent was working that it has not read yet. They
 * are dimmed until it picks them up at its next step.
 */
export function QueuedMessages({
	messages,
	workspaceId,
	canSaveFiles,
	tediNames,
	viewerId = null,
	onChangeMessage,
	connected = false,
}: {
	messages: readonly ChatQueuedMessage[];
	tediNames: Record<string, string>;
	workspaceId: string;
	canSaveFiles: boolean;
	/** The person reading; their own messages carry no name. */
	viewerId?: string | null;
	onChangeMessage?: (change: QueuedMessageChange) => boolean;
	connected?: boolean;
}) {
	if (messages.length === 0) return null;
	return (
		<ul aria-label="Messages not read yet" className="workspace-chat-queued">
			{messages.map((message) => (
				<li data-testid="workspace-chat-queued-message" key={message.messageId}>
					{ownMessage(message, viewerId) ? null : (
						<WorkspaceChatAuthor
							id={message.authorId}
							kind={message.authorKind}
							tediNames={tediNames}
						/>
					)}
					{message.editing &&
					onChangeMessage &&
					message.authorId === viewerId ? (
						<QueuedMessageEditor
							message={message}
							onChangeMessage={onChangeMessage}
							connected={connected}
						/>
					) : (
						<div className="workspace-chat-queued-text">
							<UserBubble
								text={message.text}
								sentAt={
									ownMessage(message, viewerId)
										? Date.parse(message.at)
										: undefined
								}
							/>
						</div>
					)}
					<WorkspaceChatFocusChip focus={message.focus} />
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
					<div className="flex items-center gap-1">
						<Text as="span" role="caption" tone="secondary">
							{message.editing
								? "Editing"
								: message.next
									? "Next in chat · unread"
									: "Queued in chat · unread"}
						</Text>
						{onChangeMessage &&
						message.authorKind === "person" &&
						message.authorId &&
						message.authorId === viewerId &&
						!message.editing ? (
							<>
								<WithTooltip label="Edit">
									<Button
										type="button"
										size="icon-sm"
										variant="ghost"
										icon={<PencilSimple />}
										aria-label="Edit queued message"
										disabled={!connected}
										onClick={() =>
											onChangeMessage({
												action: "begin_edit",
												messageId: message.messageId,
											})
										}
									/>
								</WithTooltip>
								<WithTooltip label="Remove">
									<Button
										type="button"
										size="icon-sm"
										variant="ghost"
										icon={<X />}
										aria-label="Remove queued message"
										disabled={!connected}
										onClick={() =>
											onChangeMessage({
												action: "remove",
												messageId: message.messageId,
											})
										}
									/>
								</WithTooltip>
								<WithTooltip label="Send next">
									<Button
										type="button"
										size="icon-sm"
										variant="ghost"
										icon={<PaperPlaneRight />}
										aria-label="Send queued message next"
										disabled={!connected || message.next}
										onClick={() =>
											onChangeMessage({
												action: "send_next",
												messageId: message.messageId,
											})
										}
									/>
								</WithTooltip>
							</>
						) : null}
					</div>
				</li>
			))}
		</ul>
	);
}

function QueuedMessageEditor({
	message,
	onChangeMessage,
	connected,
}: {
	message: ChatQueuedMessage;
	onChangeMessage: (change: QueuedMessageChange) => boolean;
	connected: boolean;
}) {
	const [text, setText] = useState(message.text);
	const messageId = message.messageId;
	const cancel = () => onChangeMessage({ action: "cancel_edit", messageId });
	return (
		<form
			className="flex w-full flex-col items-end gap-1"
			onSubmit={(event) => {
				event.preventDefault();
				if (connected && text.trim())
					onChangeMessage({
						action: "save_edit",
						messageId,
						text: text.trim(),
					});
			}}
		>
			<Textarea
				aria-label="Edit queued message"
				autoFocus
				value={text}
				onChange={(event) => setText(event.target.value)}
				onKeyDown={(event) => {
					if (
						event.key === "Escape" &&
						!event.nativeEvent.isComposing &&
						connected
					) {
						event.preventDefault();
						cancel();
					}
				}}
			/>
			<div className="flex gap-1">
				<Button
					type="button"
					size="xs"
					variant="ghost"
					disabled={!connected}
					onClick={cancel}
				>
					Cancel
				</Button>
				<Button type="submit" size="xs" disabled={!connected || !text.trim()}>
					Save
				</Button>
			</div>
		</form>
	);
}

/** Messages the agent read while it worked on a turn, under the turn's first one. */
export function AddedMessages({
	messages,
	workspaceId,
	canSaveFiles,
	tediNames,
	viewerId = null,
}: {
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
				<div key={message.messageId} data-testid="workspace-chat-added-message">
					{ownMessage(message, viewerId) ? null : (
						<WorkspaceChatAuthor
							id={message.authorId}
							kind={message.authorKind}
							tediNames={tediNames}
						/>
					)}
					<UserBubble
						text={message.text}
						sentAt={
							ownMessage(message, viewerId) ? Date.parse(message.at) : undefined
						}
					/>
					<WorkspaceChatFocusChip focus={message.focus} />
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
