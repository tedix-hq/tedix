import { LinkSimple, ListPlus } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { Button } from "@/components/kumo/button";
import { PROMPT_LINK_MAX } from "@/lib/chat-links";
import { copyPromptLink } from "./copy-prompt-link";
import { Text } from "@/components/kumo/text";
import { WorkspaceChatMessageFiles } from "@/components/workspace-chat-message-files";
import { canvasGadgetsQueryOptions } from "@/lib/query-options/workspaces";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { StartSideChatButton } from "./start-side-chat-button";
import { PinMessageButton } from "./workspace-chat-pins";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { UserBubble } from "./chat-user-message";

const ChatTaskDialog = lazy(() =>
	import("./new-task-dialog").then((module) => ({
		default: module.ChatTaskDialog,
	})),
);

export function TurnPrompt({
	turn,
	showPrompt,
	workspaceId,
	canSaveFiles,
	viewerId,
	tediNames,
	onEdit,
	onStartSideChat,
}: {
	turn: ChatTurn;
	showPrompt: boolean;
	workspaceId: string;
	canSaveFiles: boolean;
	viewerId: string | null;
	tediNames: Record<string, string>;
	onEdit: (() => void) | null;
	onStartSideChat?: (text: string) => void;
}) {
	const own =
		turn.authorKind === "person" &&
		(turn.authorId === "" || turn.authorId === viewerId);
	const report = turn.handedFrom || turn.runReport || turn.commandReport;
	const scheduled =
		turn.authorId === "workspace_object" &&
		turn.turnId.startsWith("chat-schedule:");
	const files =
		showPrompt && turn.attachments?.length ? (
			<WorkspaceChatMessageFiles
				workspaceId={workspaceId}
				files={turn.attachments}
				chat={
					turn.attachmentSeq
						? { conversationId: turn.conversationId, seq: turn.attachmentSeq }
						: undefined
				}
				canSave={canSaveFiles}
			/>
		) : null;
	return (
		<>
			{report ? (
				<>
					<Text role="caption" tone="secondary">
						{turn.text}
					</Text>
					{files}
				</>
			) : showPrompt && (turn.text || files) ? (
				<>
					{scheduled ? (
						<Text role="caption" tone="secondary">
							Chat automation
						</Text>
					) : turn.authorId && !own ? (
						<WorkspaceChatAuthor
							id={turn.authorId}
							kind={turn.authorKind}
							tediNames={tediNames}
						/>
					) : null}
					<UserBubble
						text={turn.text}
						files={files}
						sentAt={Date.parse(turn.startedAt)}
						onEdit={own && turn.text ? onEdit : null}
						editLabel="Edit from here"
						actions={
							turn.text ? (
								<>
									<PinMessageButton turnId={turn.turnId} part="message" />
									{onStartSideChat ? (
										<>
											<MakeTaskButton
												workspaceId={workspaceId}
												text={turn.text}
											/>
											<StartSideChatButton
												onClick={() => onStartSideChat(turn.text)}
											/>
										</>
									) : null}
									{own ? <CopyPromptLink text={turn.text} /> : null}
								</>
							) : null
						}
					/>
					{turn.fromAppId ? (
						<AskedFromApp workspaceId={workspaceId} appId={turn.fromAppId} />
					) : null}
					{turn.askedByAgent ? (
						<div className="workspace-chat-user">
							<Text role="caption" tone="secondary">
								Sent by an agent
							</Text>
						</div>
					) : null}
					<WorkspaceChatFocusChip focus={turn.focus} />
				</>
			) : null}
		</>
	);
}

/** Opens the new task form with this message filled in; no agent is needed. */
function MakeTaskButton({
	workspaceId,
	text,
}: {
	workspaceId: string;
	text: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<>
			<Button
				aria-label="Make a task"
				icon={<ListPlus size={16} />}
				onClick={() => setOpen(true)}
				size="icon-sm"
				title="Make a task from this message"
				variant="ghost"
			/>
			{open ? (
				<Suspense fallback={null}>
					<ChatTaskDialog
						workspaceId={workspaceId}
						text={text}
						onClose={() => setOpen(false)}
					/>
				</Suspense>
			) : null}
		</>
	);
}

/** A link that opens a new chat with this message filled in. */
function CopyPromptLink({ text }: { text: string }) {
	if (text.length > PROMPT_LINK_MAX) return null;
	return (
		<Button
			aria-label="Copy prompt link"
			icon={<LinkSimple size={16} />}
			onClick={() => copyPromptLink(text)}
			size="icon-sm"
			title="Copy a link that opens a new chat with this message filled in"
			variant="ghost"
		/>
	);
}

/** Under a message an app sent for the person: which app it came from. */
function AskedFromApp({
	workspaceId,
	appId,
}: {
	workspaceId: string;
	appId: string;
}) {
	const apps = useQuery(canvasGadgetsQueryOptions(workspaceId));
	const name = apps.data?.items.find((app) => app.id === appId)?.name;
	return (
		<div
			className="workspace-chat-user"
			data-testid="workspace-chat-asked-from"
		>
			<Text role="caption" tone="secondary">
				Asked from {name ?? "a workspace app"}
			</Text>
		</div>
	);
}
