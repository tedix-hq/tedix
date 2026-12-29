import { LinkSimple } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/kumo/button";
import { toast } from "@/components/kumo/toast";
import { copyText } from "@/hooks/use-copy-text";
import { PROMPT_LINK_MAX, promptLink } from "@/lib/chat-links";
import { Text } from "@/components/kumo/text";
import { WorkspaceChatMessageFiles } from "@/components/workspace-chat-message-files";
import { canvasGadgetsQueryOptions } from "@/lib/query-options/workspaces";
import type { ChatTurn } from "@/lib/workspace-chat-state";
import { StartSideChatButton } from "./start-side-chat-button";
import { WorkspaceChatAuthor } from "./workspace-chat-author";
import { WorkspaceChatFocusChip } from "./workspace-chat-focus-chip";
import { UserBubble } from "./chat-user-message";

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
					{turn.authorId && !own ? (
						<WorkspaceChatAuthor
							id={turn.authorId}
							kind={turn.authorKind}
							tediNames={tediNames}
						/>
					) : null}
					<UserBubble
						text={turn.text}
						files={files}
						sentAt={own ? Date.parse(turn.startedAt) : undefined}
						onEdit={own && turn.text ? onEdit : null}
						editLabel="Edit from here"
						actions={
							own && turn.text ? (
								<>
									{onStartSideChat ? (
										<StartSideChatButton
											onClick={() => onStartSideChat(turn.text)}
										/>
									) : null}
									<CopyPromptLink text={turn.text} />
								</>
							) : null
						}
					/>
					{!own && turn.text && onStartSideChat ? (
						<div className="self-end">
							<StartSideChatButton onClick={() => onStartSideChat(turn.text)} />
						</div>
					) : null}
					{turn.fromAppId ? (
						<AskedFromApp workspaceId={workspaceId} appId={turn.fromAppId} />
					) : null}
					<WorkspaceChatFocusChip focus={turn.focus} />
				</>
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
			onClick={() =>
				void copyText(promptLink(text)).then((ok) =>
					ok
						? toast.success("Prompt link copied")
						: toast.error("Could not copy the link"),
				)
			}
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
